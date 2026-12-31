const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { instrument, auditOutcome, main } = require('../scripts/perf-browser-audit');
const { aggregate } = require('../scripts/lib/perf-metrics');
const { waitForFile } = require('./helpers/marker-file');

function driver() {
  const browser = new EventEmitter();
  browser.call = async () => ({ body: JSON.stringify({ fills: Array.from({ length: 100 }, () => ({ side: 'buy' })), pageInfo: { total: 30000 } }) });
  return browser;
}
describe('browser audit evidence', () => {
  it('measures real overlapping requests with encoded and decoded bytes, without retaining bodies or values', async () => {
    const browser = driver();
    const metrics = instrument(browser, 'http://127.0.0.1:1234');
    metrics.phase = 'transactions';
    for (const [id, start, end] of [['a', 1, 3], ['b', 2, 4]]) {
      browser.emit('Network.requestWillBeSent', { requestId: id, type: 'Fetch', timestamp: start, request: { method: 'GET', url: 'http://127.0.0.1:1234/api/coinbase/regime/fills?pair=synthetic-private-value&paged=true' } });
      browser.emit('Network.responseReceived', { requestId: id, response: { status: 200 } });
      browser.emit('Network.dataReceived', { requestId: id, dataLength: 1000 });
      browser.emit('Network.loadingFinished', { requestId: id, timestamp: end, encodedDataLength: 450 });
    }
    await metrics.flush();
    const report = aggregate(metrics.collector, 'transactions', 60000);
    const row = Object.values(report.http)[0];
    assert.equal(row.wireBytes, 900);
    assert.equal(row.decodedBytes, 2000);
    assert.equal(row.maxOverlap, 2);
    assert.ok(metrics.pages.every(page => page.compact && page.rows === 100 && page.total === 30000));
    assert.ok(!JSON.stringify(metrics.collector).includes('synthetic-private-value'));
    assert.ok(!JSON.stringify(metrics.pages).includes('side'));
  });
  it('counts websocket payload bytes by direction and safe event name, including protocol overhead separately', () => {
    const browser = driver();
    const metrics = instrument(browser, 'http://127.0.0.1:1234');
    metrics.phase = 'idle';
    const payload = JSON.stringify({ t: 'event', e: 'regime:status', p: { secret: 'never-store-this' } });
    browser.emit('Network.webSocketFrameReceived', { timestamp: 1, response: { opcode: 1, payloadData: payload } });
    browser.emit('Network.webSocketFrameReceived', { timestamp: 1, response: { opcode: 1, payloadData: '{"t":"event","e":"regime:state"}' } });
    browser.emit('Network.webSocketFrameSent', { timestamp: 2, response: { opcode: 1, payloadData: '{"t":"pong"}' } });
    browser.emit('Network.webSocketFrameReceived', { timestamp: 3, response: { opcode: 1, payloadData: '{"t":"event","e":"private-event-name","p":{}}' } });
    const report = aggregate(metrics.collector, 'idle', 60000);
    assert.equal(report.ws['in regime:status'].bytes, Buffer.byteLength(payload));
    assert.equal(report.ws['in regime:state'].count, 1);
    assert.equal(report.ws['out protocol'].count, 1);
    assert.equal(report.ws['in other'].count, 1);
    assert.ok(!JSON.stringify(report).includes('never-store-this'));
    assert.ok(!JSON.stringify(report).includes('private-event-name'));
  });
  it('distinguishes navigation cancellation from missing evidence and records browser errors', () => {
    const browser = driver();
    const metrics = instrument(browser, 'http://127.0.0.1:1234');
    const start = id => browser.emit('Network.requestWillBeSent', { requestId: id, type: 'XHR', timestamp: 1, request: { method: 'GET', url: 'http://127.0.0.1:1234/api/coinbase/config' } });
    start('canceled');
    browser.emit('Network.loadingFailed', { requestId: 'canceled', canceled: true });
    assert.equal(metrics.incomplete, 0);
    start('failed');
    browser.emit('Network.loadingFailed', { requestId: 'failed', canceled: false });
    browser.emit('Runtime.exceptionThrown', {});
    assert.equal(metrics.incomplete, 1);
    assert.equal(metrics.runtimeErrors, 1);
  });
  it('bounds outstanding reads and reports incomplete evidence as UNVERIFIED', async () => {
    const browser = driver();
    const metrics = instrument(browser, 'http://127.0.0.1:1234');
    browser.emit('Network.requestWillBeSent', { requestId: 'stalled', type: 'Fetch', timestamp: 1, request: { method: 'GET', url: 'http://127.0.0.1:1234/api/coinbase/config?pair=synthetic' } });
    await metrics.flush(20);
    assert.equal(metrics.incomplete, 1);
    assert.equal(metrics.collector.http.length, 1);
    assert.equal(metrics.collector.http[0].wireBytes, null);
    assert.equal(auditOutcome([{ ok: true }], metrics.incomplete, 60000).verdict, 'UNVERIFIED');
    assert.equal(auditOutcome([{ ok: false }], metrics.incomplete, 60000).verdict, 'UNVERIFIED');
    assert.equal(auditOutcome([{ ok: true }], 0, 1000).verdict, 'UNVERIFIED');
    assert.equal(auditOutcome([{ ok: true }], 0, 60000).verdict, 'PASS');
    assert.equal(auditOutcome([{ ok: false }], 0, 60000).verdict, 'FAIL');
  });
  it('reports missing browser as UNVERIFIED, without starting a gateway', async () => {
    const old = process.env.CM_PERF_CHROME;
    const log = console.log;
    process.env.CM_PERF_CHROME = '/nonexistent/synthetic-chrome';
    let result;
    console.log = value => { result = JSON.parse(value); };
    try {
      assert.equal(await main([]), 2);
      assert.equal(result.verdict, 'UNVERIFIED');
      assert.equal(result.stage, 'browser');
    } finally {
      console.log = log;
      if (old === undefined) delete process.env.CM_PERF_CHROME;
      else process.env.CM_PERF_CHROME = old;
    }
  });
});


describe('real disposable browser fixture', () => {
  const options = { fills: 300, buildUi: false };
  it('enrolls privately and serves all scenario reads from valid fund ledgers', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { startBrowserFixture } = require('../scripts/lib/perf-browser-fixture');
    const fixture = await startBrowserFixture(options);
    try {
      // A closed loopback port that is not an engine's: the gateway's preload must refuse it.
      const probe = require('node:child_process').spawnSync(process.execPath, ['--require', './perf-preload.cjs', '-e',
        "try { new WebSocket('ws://127.0.0.1:9'); console.log('opened'); } catch (err) { console.log(err.message); } process.exit()"],
      { cwd: fixture.dir, env: { PATH: process.env.PATH }, encoding: 'utf8' });
      assert.match(probe.stdout, /fixture outbound WebSocket disabled/);
      const html = await fetch(fixture.baseUrl).then(response => response.text());
      assert.match(html, /<title>Synthetic audit fixture<\/title>/);
      const anonymous = await fetch(`${fixture.baseUrl}/api/auth/session`).then(response => response.json());
      assert.equal(anonymous.authenticated, false);
      assert.equal(anonymous.bootstrapRequired, false);
      assert.equal(fs.existsSync(path.join(fixture.dir, 'data/operator-bootstrap-secret')), false);
      const login = await fetch(`${fixture.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: fixture.password }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];
      for (const [exchange, pair] of fixture.funds) {
        const rows = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'data', exchange, pair, 'fill-ledger.json')));
        assert.equal(rows.length, options.fills);
        assert.equal(new Set(rows.map(row => row.tradeId)).size, rows.length);
        assert.ok(rows.every(row => typeof row.tradeId === 'string' && row.tradeId && Number.isFinite(row.timestamp)));
        for (const route of ['fills?paged=true&limit=100', 'fills/cycles?', 'fills/cycles?revision=synthetic-1', 'status?', 'manual-trades?', 'chart-data?']) {
          const response = await fetch(`${fixture.baseUrl}/api/${exchange}/regime/${route}&pair=${encodeURIComponent(pair)}`, { headers: { cookie } });
          assert.equal(response.status, 200, `${exchange}/${pair}/${route}`);
          const body = await response.json();
          assert.notEqual(body.success, false);
          if (route.startsWith('fills?')) {
            assert.equal(body.fills.length, 100);
            assert.equal(body.pageInfo.total, rows.length);
          }
          if (route.startsWith('fills/cycles')) {
            const { createTransactionsReadView } = require('../src/ledger/transactions-regime-query');
            const revision = new URLSearchParams(route.split('?')[1]).get('revision');
            const expected = createTransactionsReadView(() => rows, () => 'synthetic-1').aggregates(revision ? { revision } : {});
            for (const key of Object.keys(expected)) assert.deepEqual(body[key], expected[key]);
          }
        }
      }
    } finally {
      await fixture.stop();
      assert.equal(fs.existsSync(fixture.dir), false);
    }
  });
  it('cleans owned gateway, engines and storage after enrollment setup fails', async t => {
    const fs = require('node:fs');
    const { startBrowserFixture } = require('../scripts/lib/perf-browser-fixture');
    const fixtureDir = captureTempDir(t);
    // Only the fixture's enrollment request fails; its sign-in probes pass through.
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => (init?.method === 'PUT' && String(url).endsWith('/api/auth/password')
      ? Promise.resolve(new Response('{}', { status: 500 }))
      : realFetch(url, init)));
    await assert.rejects(startBrowserFixture(options), /fixture enrollment failed/);
    assert.ok(fixtureDir());
    assert.equal(fs.existsSync(fixtureDir()), false);
  });

  it('stops the in-flight UI build and removes its copy when aborted', { timeout: 30000 }, async t => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { startBrowserFixture } = require('../scripts/lib/perf-browser-fixture');
    const { isProcessRunning } = require('../scripts/lib/process-group');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-build-test-'));
    let pid;
    t.after(() => {
      if (pid && isProcessRunning(pid)) process.kill(pid, 'SIGKILL');
      fs.rmSync(root, { recursive: true, force: true });
    });
    const marker = path.join(root, 'building');
    const viteBin = hangingBuild(root, marker);
    const fixtureDir = captureTempDir(t);
    const controller = new AbortController();
    const started = assert.rejects(startBrowserFixture({ viteBin, signal: controller.signal }), { name: 'AbortError' });
    pid = Number(await waitForFile(marker));
    controller.abort();
    await started;
    assert.equal(isProcessRunning(pid), false);
    assert.equal(fs.existsSync(fixtureDir()), false);
  });

  it('stops a gateway that just started and removes its copy when aborted', { timeout: 30000 }, async t => {
    const fs = require('node:fs');
    const { startBrowserFixture } = require('../scripts/lib/perf-browser-fixture');
    const fixtureDir = captureTempDir(t);
    const controller = new AbortController();
    const realFetch = globalThis.fetch;
    let sessionUrl;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const response = await realFetch(url, init);
      if (response.ok) { sessionUrl = url; controller.abort(); }
      return response;
    });
    await assert.rejects(startBrowserFixture({ ...options, signal: controller.signal }), { name: 'AbortError' });
    await assert.rejects(realFetch(sessionUrl), 'the gateway must no longer listen');
    assert.equal(fs.existsSync(fixtureDir()), false);
  });
});

/** The last temp directory the code under test creates from here on, which it never returns when it fails. */
function captureTempDir(t) {
  const fs = require('node:fs');
  const mkdtemp = fs.mkdtempSync;
  let dir;
  t.mock.method(fs, 'mkdtempSync', function (...args) { return (dir = mkdtemp.apply(this, args)); });
  return () => dir;
}

/** A stand-in Vite CLI that reports its pid and never finishes. */
function hangingBuild(root, marker) {
  const fs = require('node:fs');
  const script = require('node:path').join(root, 'hanging-build.cjs');
  fs.writeFileSync(script, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker + '.tmp')}, String(process.pid));
fs.renameSync(${JSON.stringify(marker + '.tmp')}, ${JSON.stringify(marker)});
setInterval(() => {}, 1000);
`);
  return script;
}

// The entry scripts run in their own process, so a real signal reaches their handlers.
describe('harness entry scripts on a termination signal', { skip: process.platform === 'win32' }, () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { isProcessRunning } = require('../scripts/lib/process-group');
  const { createStubChrome } = require('./helpers/stub-chrome');
  const SMOKE = require.resolve('../scripts/admin-react19-browser-smoke');
  const AUDIT = require.resolve('../scripts/perf-browser-audit');

  /**
   * Run `main(...args)` of an entry script with a private TMPDIR and a stub
   * Chrome, recording the pid of every child it spawns.
   */
  function harness(t, chrome) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-signal-test-'));
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(tmp);
    const pidFile = path.join(root, 'pids');
    fs.writeFileSync(pidFile, '');
    const marker = path.join(root, 'hung');
    const release = path.join(root, 'release');
    const stub = createStubChrome(root, {
      stateFile: path.join(root, 'state.json'), markerFile: marker, ...chrome,
      ...(chrome.holdOnStop ? { releaseFile: release } : {}),
    });
    let child;
    let output = '';
    const pids = () => {
      const spawned = fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number);
      // The stub's helper is a grandchild, known only from its marker.
      if (fs.existsSync(marker) && chrome.mode.startsWith('hang')) {
        const { helperPid } = JSON.parse(fs.readFileSync(marker, 'utf8'));
        if (helperPid) spawned.push(helperPid);
      }
      return spawned;
    };
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      for (const pid of pids()) if (isProcessRunning(pid)) process.kill(pid, 'SIGKILL');
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    return {
      root, marker, release,
      start(script, args, chromePath = stub, preamble = '') {
        const runner = path.join(root, 'runner.cjs');
        fs.writeFileSync(runner, `const fs = require('node:fs');
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  if (child.pid) fs.appendFileSync(${JSON.stringify(pidFile)}, child.pid + '\\n');
  return child;
};${preamble}
require(${JSON.stringify(script)}).main(...${JSON.stringify(args)}).then(code => { process.exitCode = code; });
`);
        child = spawn(process.execPath, [runner], {
          env: { ...process.env, TMPDIR: tmp, CM_PERF_CHROME: chromePath }, stdio: ['ignore', 'pipe', 'pipe'],
        });
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
        // Bounded, so a script that ignores the signal fails here and the hook below kills it.
        const exit = once(child, 'close', { signal: AbortSignal.timeout(30000) });
        return {
          child, exit,
          reached: file => waitForFile(file, () => (child.exitCode !== null ? `script exited ${child.exitCode}: ${output}` : null)),
          output: () => output,
        };
      },
      assertNothingLeft(expectedChildren) {
        const owned = pids();
        assert.ok(owned.length >= expectedChildren, `expected ${expectedChildren} recorded processes, got ${owned.length}`);
        assert.deepEqual(owned.filter(isProcessRunning), [], 'no child process may survive');
        assert.deepEqual(fs.readdirSync(tmp).filter(name => name.startsWith('cm-')), [], 'no temp directory may survive');
      },
    };
  }

  const exitCode = signal => 128 + os.constants.signals[signal];
  const quickBuild = root => {
    const script = path.join(root, 'quick-build.cjs');
    fs.writeFileSync(script, '');
    return script;
  };

  it('smoke: cleans up when interrupted during the UI build', async t => {
    const h = harness(t, { mode: 'hang' });
    const run = h.start(SMOKE, [{ buildScript: hangingBuild(h.root, h.marker) }]);
    await run.reached(h.marker);
    run.child.kill('SIGINT');
    assert.deepEqual(await run.exit, [exitCode('SIGINT'), null], run.output());
    h.assertNothingLeft(1);
  });

  for (const [step, signal, chrome] of [
    ['Chrome startup', 'SIGTERM', { mode: 'hang' }],
    ['a DevTools call', 'SIGHUP', { mode: 'hang-call', hangOn: 'Page.navigate' }],
  ]) {
    it(`smoke: cleans up when interrupted during ${step}`, async t => {
      const h = harness(t, chrome);
      const run = h.start(SMOKE, [{ buildScript: quickBuild(h.root) }]);
      await run.reached(h.marker);
      run.child.kill(signal);
      assert.deepEqual(await run.exit, [exitCode(signal), null], run.output());
      h.assertNothingLeft(3);
    });
  }

  it('smoke: a second signal does not cut cleanup short', async t => {
    const h = harness(t, { mode: 'hang', holdOnStop: true });
    const run = h.start(SMOKE, [{ buildScript: quickBuild(h.root) }]);
    await run.reached(h.marker);
    run.child.kill('SIGINT');
    await run.reached(h.release + '.term'); // cleanup is now waiting on Chrome
    run.child.kill('SIGTERM');
    run.child.kill('SIGINT');
    fs.writeFileSync(h.release, '');
    assert.deepEqual(await run.exit, [exitCode('SIGINT'), null], run.output());
    h.assertNothingLeft(3);
  });

  it('smoke: an interrupted run still reports a temp directory it could not remove', async t => {
    const h = harness(t, { mode: 'hang' });
    const run = h.start(SMOKE, [{ buildScript: hangingBuild(h.root, h.marker) }], undefined, `
const rmSync = fs.rmSync;
fs.rmSync = (target, options) => {
  if (String(target).includes('cm-react19-smoke-')) throw new Error('synthetic removal failure');
  return rmSync(target, options);
};`);
    await run.reached(h.marker);
    run.child.kill('SIGINT');
    assert.deepEqual(await run.exit, [exitCode('SIGINT'), null], run.output());
    assert.match(run.output(), /Smoke fixture cleanup failed[\s\S]*synthetic removal failure/);
  });

  it('smoke: an ordinary failure still exits 1 with its message', async t => {
    const h = harness(t, { mode: 'hang' });
    const run = h.start(SMOKE, [{ buildScript: quickBuild(h.root) }], path.join(h.root, 'no-chrome'));
    assert.deepEqual(await run.exit, [1, null]);
    assert.match(run.output(), /Chrome unavailable;/);
    h.assertNothingLeft(1);
  });

  it('audit: a first signal during cleanup still reports an interrupted run', async t => {
    const h = harness(t, { mode: 'partial-port', holdOnStop: true });
    const viteBin = path.join(h.root, 'failing-build.cjs');
    fs.writeFileSync(viteBin, 'process.exit(1);');
    const received = path.join(h.root, 'received');
    const run = h.start(AUDIT, [[], { fixtureOptions: { viteBin } }], undefined, `
process.on('SIGINT', () => fs.writeFileSync(${JSON.stringify(received)}, ''));`);
    await run.reached(h.release + '.term'); // the run has ended and is stopping Chrome
    run.child.kill('SIGINT');
    await run.reached(received); // on a busy machine the run could otherwise finish before the signal arrives
    fs.writeFileSync(h.release, '');
    assert.deepEqual(await run.exit, [exitCode('SIGINT'), null], run.output());
    assert.match(run.output(), /interrupted by SIGINT/);
    h.assertNothingLeft(2);
  });

  for (const [step, signal, chrome, children] of [
    ['Chrome startup', 'SIGINT', { mode: 'hang' }, 2],
    ['the scenario, with the gateway running', 'SIGTERM', { mode: 'hang-call', hangOn: 'Runtime.evaluate' }, 3],
  ]) {
    it(`audit: cleans up when interrupted during ${step}`, async t => {
      const h = harness(t, chrome);
      const run = h.start(AUDIT, [[], { fixtureOptions: { fills: 300, buildUi: false } }]);
      await run.reached(h.marker);
      run.child.kill(signal);
      assert.deepEqual(await run.exit, [exitCode(signal), null], run.output());
      assert.match(run.output(), new RegExp(`interrupted by ${signal}`));
      h.assertNothingLeft(children);
    });
  }
});
