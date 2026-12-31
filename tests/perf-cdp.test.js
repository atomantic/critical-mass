// @ts-check
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startChrome } = require('../scripts/lib/perf-cdp');
const { isProcessRunning } = require('../scripts/lib/process-group');
const { createStubChrome } = require('./helpers/stub-chrome');
const { waitForFile } = require('./helpers/marker-file');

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

describe('perf-cdp startChrome abort', { skip: process.platform === 'win32' }, () => {
  // An abort that is ignored must fail here, so the teardown hook can kill the stub.
  const bounded = { timeout: 20000 };
  function setup(t, mode, extra = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-cdp-test-'));
    const stateFile = path.join(root, 'state.json');
    const markerFile = path.join(root, 'hung.json');
    const stub = createStubChrome(root, { mode, stateFile, markerFile, ...extra });
    let pids = [];
    t.after(() => {
      for (const pid of pids) if (isProcessRunning(pid)) process.kill(pid, 'SIGKILL');
      fs.rmSync(root, { recursive: true, force: true });
    });
    const hung = async () => {
      const { pid, helperPid } = JSON.parse(await waitForFile(markerFile));
      pids = [pid, helperPid];
    };
    const assertReaped = () => {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(state.attempts, 1, 'an abort must not retry');
      assert.deepEqual(pids.map(isProcessRunning), [false, false], 'Chrome and its helper must be stopped');
      assert.equal(fs.existsSync(state.dirs[0]), false, 'temp profile dir should be removed on abort');
    };
    return { stub, stateFile, hung, assertReaped };
  }

  for (const [step, mode] of [['port polling', 'hang'], ['the /json/new fetch', 'hang-json'], ['the WebSocket open', 'hang-upgrade']]) {
    it(`reaps the process group and profile when aborted during ${step}`, bounded, async t => {
      const { stub, hung, assertReaped } = setup(t, mode);
      const controller = new AbortController();
      const started = assert.rejects(
        startChrome(stub, { startupTimeoutMs: 60000, startupRetries: 1, pollIntervalMs: 10, signal: controller.signal }),
        { name: 'AbortError' }
      );
      await hung();
      controller.abort();
      await started;
      assertReaped();
    });
  }

  it('rejects pending and later calls on abort, leaving stop() to reap', bounded, async t => {
    const { stub, hung, assertReaped } = setup(t, 'hang-call', { hangOn: 'Runtime.evaluate' });
    const controller = new AbortController();
    const browser = await startChrome(stub, { signal: controller.signal });
    const pending = assert.rejects(browser.evaluate('1'), /aborted/);
    await hung();
    controller.abort();
    await pending;
    await assert.rejects(browser.call('Page.enable'), { name: 'AbortError' });
    await browser.stop();
    assertReaped();
  });

  it('launches nothing when the signal is already aborted', async t => {
    const { stub, stateFile } = setup(t, 'hang');
    await assert.rejects(startChrome(stub, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(fs.existsSync(stateFile), false);
  });
});
