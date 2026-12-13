// @ts-check
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createIPCClient } = require('../src/ipc/ipc-client');
const { IPC_CHANNELS: C, MSG_TYPE, createMessage } = require('../src/ipc/ipc-protocol');
const { ipcFailureResponse } = require('../src/routes/route-utils');
const { startEngineIpc, until, deferred, trackTimers, restoreTimers, installFakeWebSocket, FakeWebSocket, commands } = require('./helpers/ipc-command-harness');

const cleanups = [];
afterEach(async () => {
  restoreTimers();
  while (cleanups.length) await cleanups.pop()();
});
const connect = async (url) => {
  const client = createIPCClient(url, 'admission');
  cleanups.push(() => client.disconnect());
  client.connect();
  await until(() => client.isConnected(), 'IPC connection');
  return client;
};
const engine = async (register) => {
  const ipc = await startEngineIpc(register);
  cleanups.push(() => ipc.server.stop());
  return { ...ipc, client: await connect(ipc.url) };
};

describe('IPC request admission', () => {
  it('maps lifecycle refusals for requests to 503', async () => {
    const { client, server } = await engine();
    for (const [initializing, code] of [[true, 'engine-initializing'], [false, 'engine-shutting-down']]) {
      server.setInitializing(initializing);
      server.setShuttingDown(!initializing);
      for (const result of [await client.request(C.REGIME_STATUS, {})]) {
        assert.equal(result.success, false);
        assert.equal(result.code, code);
        assert.equal(result.statusCode, 503);
        assert.equal(ipcFailureResponse(result).status, 503);
      }
    }
  });

  it('delivers a Stop behind held status reads and a burst of ordinary requests (#3064)', async () => {
    const hold = deferred();
    cleanups.push(() => hold.resolve());
    let held = 0;
    let stops = 0;
    const { client, url } = await engine((server) => {
      server.onRequest(C.REGIME_STATUS, async () => { held++; await hold.promise; return { success: true }; });
      server.onRequest('test:ordinary', async () => { held++; await hold.promise; return { success: true }; });
      server.onRequest(C.REGIME_STOP, async () => { stops++; return { success: true, stopped: true }; });
    });
    const pending = [
      ...Array.from({ length: 5 }, () => client.request(C.REGIME_STATUS, {})),
      ...Array.from({ length: 40 }, () => client.request('test:ordinary', {})),
    ];
    await until(() => held === 45, 'held requests');
    assert.deepEqual(await client.request(C.REGIME_STOP, {}), { success: true, stopped: true });
    // A second connection is not refused either.
    const other = await connect(url);
    assert.deepEqual(await other.request(C.REGIME_STOP, {}), { success: true, stopped: true });
    assert.equal(stops, 2);
    hold.resolve();
    for (const result of await Promise.all(pending)) assert.deepEqual(result, { success: true });
  });

  it('clears client timers after replies and after a failed send', async () => {
    const { live } = trackTimers();
    cleanups.push(installFakeWebSocket());
    const client = createIPCClient('ws://127.0.0.1:1', 'fake');
    cleanups.push(() => client.disconnect());
    client.connect();
    const sock = FakeWebSocket.instances[0];
    sock.open();
    const requests = Array.from({ length: 40 }, () => client.request(C.REGIME_STATUS, {}));
    assert.equal(live.size, 40);
    for (const frame of commands(sock)) sock.receive(JSON.stringify(createMessage(MSG_TYPE.RESPONSE, frame.channel, { success: true }, { id: frame.id })));
    await Promise.all(requests);
    assert.equal(live.size, 0);
    mock.method(sock, 'send', () => { throw new Error('send threw'); });
    await assert.rejects(client.request('test:ordinary', {}), /send threw/);
    assert.equal(live.size, 0, 'a failed send must release its deadline');
  });
});
