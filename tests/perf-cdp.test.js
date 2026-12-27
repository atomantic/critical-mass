// @ts-check
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startChrome } = require('../scripts/lib/perf-cdp');

/**
 * Create an executable stub Chrome binary backed by a small Node script.
 * @param {string} root
 * @param {{ mode: string, stateFile: string }} config
 */
function createStubChrome(root, config) {
  const scriptPath = path.join(root, 'stub-chrome.cjs');
  const launcherPath = path.join(root, 'stub-chrome');

  fs.writeFileSync(scriptPath, `'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const config = ${JSON.stringify(config)};
const args = process.argv.slice(2);
const userDataArg = args.find(arg => arg.startsWith('--user-data-dir='));
const userDataDir = userDataArg ? userDataArg.slice('--user-data-dir='.length) : '';

let state = { attempts: 0, dirs: [], args: [], envs: [] };
try {
  state = JSON.parse(fs.readFileSync(config.stateFile, 'utf8'));
} catch {}
state.attempts += 1;
state.dirs.push(userDataDir);
state.args.push(args);
state.envs.push({
  HOME: process.env.HOME ?? null,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
});
fs.writeFileSync(config.stateFile, JSON.stringify(state));

function encodeTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer, onMessage) {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + length > buffer.length) break;
    const payload = Buffer.alloc(length);
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
      for (let i = 0; i < length; i++) payload[i] = buffer[cursor + i] ^ mask[i % 4];
    } else {
      buffer.copy(payload, 0, cursor, cursor + length);
    }
    offset = cursor + length;
    if (opcode === 0x01) onMessage(payload.toString('utf8'));
  }
  return buffer.subarray(offset);
}

function startStubServer(writePort) {
  const server = http.createServer((req, res) => {
    if (req.method === 'PUT' && req.url && req.url.startsWith('/json/new')) {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/1' }));
      return;
    }
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\\r\\n' +
      'Upgrade: websocket\\r\\n' +
      'Connection: Upgrade\\r\\n' +
      'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
    );
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = decodeFrames(Buffer.concat([pending, chunk]), text => {
        const msg = JSON.parse(text);
        const result = msg.method === 'Runtime.evaluate'
          ? { result: { value: 'stub-ok:' + msg.params.expression } }
          : {};
        socket.write(encodeTextFrame(JSON.stringify({ id: msg.id, result })));
      });
    });
  });

  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    writePort(port);
  });

  process.on('SIGTERM', () => {
    server.close();
    process.exit(0);
  });
}

if (config.mode === 'partial-port') {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '');
  startStubServer(port => {
    setTimeout(() => {
      fs.writeFileSync(portFile, '\\n');
      setTimeout(() => {
        fs.writeFileSync(portFile, String(port) + '\\n/devtools/browser/stub\\n');
      }, 30);
    }, 30);
  });
} else if (config.mode === 'early-exit') {
  process.stderr.write('stub chrome fatal: missing shared library\\n', () => {
    process.exit(1);
  });
} else if (config.mode === 'signal-kill') {
  process.stderr.write('stub chrome crashed with signal\\n', () => {
    process.kill(process.pid, 'SIGKILL');
  });
} else if (config.mode === 'timeout-bounded-stderr') {
  process.stderr.write('OLD_PREFIX_' + 'x'.repeat(6000) + 'FINAL_TAIL_MARKER\\n');
  setInterval(() => {}, 1000);
} else if (config.mode === 'retry-then-succeed') {
  if (state.attempts === 1) {
    process.stderr.write('attempt-1 stalled before port write\\n');
    setInterval(() => {}, 1000);
  } else {
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    startStubServer(port => {
      fs.writeFileSync(portFile, String(port) + '\\n/devtools/browser/stub\\n');
    });
  }
}
`);

  fs.writeFileSync(
    launcherPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    { mode: 0o755 }
  );
  return launcherPath;
}

describe('perf-cdp startChrome hardening', () => {
  it('waits past partial DevToolsActivePort writes, sets Linux flags/env, and cleans up on stop', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-cdp-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateFile = path.join(root, 'state.json');
    const stub = createStubChrome(root, { mode: 'partial-port', stateFile });

    const browser = await startChrome(stub, { startupTimeoutMs: 2000, startupRetries: 0, pollIntervalMs: 10 });
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.attempts, 1);
    const profileDir = state.dirs[0];
    assert.ok(fs.existsSync(profileDir), 'temp profile dir should exist while Chrome is running');

    if (process.platform === 'linux') {
      assert.ok(state.args[0].includes('--disable-dev-shm-usage'), 'Linux launch should include --disable-dev-shm-usage');
      assert.equal(state.envs[0].HOME, profileDir);
      assert.equal(state.envs[0].XDG_CONFIG_HOME, profileDir);
      assert.equal(state.envs[0].XDG_CACHE_HOME, profileDir);
    }

    assert.equal(await browser.evaluate('1+1'), 'stub-ok:1+1');
    await browser.stop();
    assert.equal(fs.existsSync(profileDir), false, 'temp profile dir should be removed on stop');
  });

  it('includes stderr on early exit, does not retry, and cleans up temp profile', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-cdp-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateFile = path.join(root, 'state.json');
    const stub = createStubChrome(root, { mode: 'early-exit', stateFile });

    await assert.rejects(
      startChrome(stub, { startupTimeoutMs: 2000, startupRetries: 1, pollIntervalMs: 10 }),
      /Chrome exited before DevTools startup: stub chrome fatal: missing shared library/
    );

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.attempts, 1, 'early exit must not trigger startup retry');
    assert.equal(fs.existsSync(state.dirs[0]), false, 'temp profile dir should be removed after early exit');
  });

  it('fails fast on signal-killed Chrome without retrying and cleans up temp profile', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-cdp-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateFile = path.join(root, 'state.json');
    const stub = createStubChrome(root, { mode: 'signal-kill', stateFile });

    const startedAt = Date.now();
    await assert.rejects(
      startChrome(stub, { startupTimeoutMs: 5000, startupRetries: 1, pollIntervalMs: 10 }),
      /Chrome exited before DevTools startup: stub chrome crashed with signal/
    );
    assert.ok(Date.now() - startedAt < 2000, 'signal-killed Chrome should fail fast instead of waiting for timeout');

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.attempts, 1, 'signal-killed Chrome must not trigger startup retry');
    assert.equal(fs.existsSync(state.dirs[0]), false, 'temp profile dir should be removed after signal kill');
  });

  it('includes bounded stderr tail on startup timeout and cleans up temp profiles', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-cdp-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateFile = path.join(root, 'state.json');
    const stub = createStubChrome(root, { mode: 'timeout-bounded-stderr', stateFile });

    await assert.rejects(
      startChrome(stub, { startupTimeoutMs: 2_000, startupRetries: 0, pollIntervalMs: 10 }),
      error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /^Chrome DevTools startup timed out:/);
        assert.match(error.message, /FINAL_TAIL_MARKER/);
        assert.equal(error.message.includes('OLD_PREFIX_'), false, 'stderr capture must keep only the bounded tail');
        return true;
      }
    );

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.attempts, 1);
    assert.equal(fs.existsSync(state.dirs[0]), false, 'temp profile dir should be removed after timeout');
  });

  it('recovers via bounded retry after one startup timeout and cleans up both temp profiles', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-cdp-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateFile = path.join(root, 'state.json');
    const stub = createStubChrome(root, { mode: 'retry-then-succeed', stateFile });

    const browser = await startChrome(stub, { startupTimeoutMs: 2_000, startupRetries: 1, pollIntervalMs: 10 });
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.attempts, 2, 'should recover on second attempt');
    assert.equal(fs.existsSync(state.dirs[0]), false, 'failed attempt temp profile dir should be cleaned up before retry');
    assert.equal(fs.existsSync(state.dirs[1]), true, 'active attempt temp profile dir should exist while running');

    assert.equal(await browser.evaluate('ok'), 'stub-ok:ok');
    await browser.stop();
    assert.equal(fs.existsSync(state.dirs[1]), false, 'active attempt temp profile dir should be removed on stop');
  });

  it('preserves Chrome unavailable error prefix when binary is missing', async () => {
    await assert.rejects(
      startChrome('/nonexistent/critical-mass-chrome-binary', { startupTimeoutMs: 100, startupRetries: 1 }),
      { message: /^Chrome unavailable;/ }
    );
  });
});
