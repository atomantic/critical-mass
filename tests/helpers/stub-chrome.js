// @ts-check
'use strict';
// A stand-in Chrome binary speaking just enough DevTools for startChrome.

const fs = require('node:fs');
const path = require('node:path');

/**
 * Create an executable stub Chrome binary backed by a small Node script.
 *
 * The `hang*` modes stall at one step of the protocol and then write
 * `{ pid, helperPid }` to `markerFile`, so a test can interrupt exactly there:
 * `hang` never publishes a port, `hang-json` never answers /json/new,
 * `hang-upgrade` never accepts the socket, and `hang-call` never answers the
 * `hangOn` method. With `releaseFile`, a hung stub asked to stop writes
 * `<releaseFile>.term` and exits only once `releaseFile` exists.
 *
 * @param {string} root
 * @param {{ mode: string, stateFile: string, markerFile?: string, hangOn?: string, releaseFile?: string }} config
 */
function createStubChrome(root, config) {
  const scriptPath = path.join(root, 'stub-chrome.cjs');
  const launcherPath = path.join(root, 'stub-chrome');

  fs.writeFileSync(scriptPath, `'use strict';
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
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

// Stands for Chrome's renderer and GPU processes: same group, separate pid.
let helper;
if (config.mode.startsWith('hang')) {
  helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  setInterval(() => {}, 1000);
}
function reachedHang() {
  // Renamed into place so a waiting test never reads a half-written marker.
  fs.writeFileSync(config.markerFile + '.tmp', JSON.stringify({ pid: process.pid, helperPid: helper.pid }));
  fs.renameSync(config.markerFile + '.tmp', config.markerFile);
}
function onTerm(close) {
  if (!config.releaseFile) { close(); process.exit(0); }
  fs.writeFileSync(config.releaseFile + '.term', '');
  setInterval(() => { if (fs.existsSync(config.releaseFile)) process.exit(0); }, 10);
}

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
      if (config.mode === 'hang-json') return reachedHang();
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/1' }));
      return;
    }
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    if (config.mode === 'hang-upgrade') return reachedHang();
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
        if (config.mode === 'hang-call' && msg.method === config.hangOn) return reachedHang();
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

  process.on('SIGTERM', () => onTerm(() => server.close()));
}

function publishPort() {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  startStubServer(port => {
    fs.writeFileSync(portFile, String(port) + '\\n/devtools/browser/stub\\n');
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
    publishPort();
  }
} else if (config.mode === 'hang') {
  process.on('SIGTERM', () => onTerm(() => {}));
  reachedHang();
} else if (config.mode.startsWith('hang-')) {
  publishPort();
}
`);

  fs.writeFileSync(
    launcherPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    { mode: 0o755 }
  );
  return launcherPath;
}

module.exports = { createStubChrome };
