// @ts-check
/**
 * Lifecycle tests for scripts/test.js (the `npm test` runner). Each case runs
 * the runner against a fixture child inside a private TMPDIR parent so nothing
 * touches the real system temp directory.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { defaultChildArgs, parseSelection, ROOT_PREFIX } = require('../scripts/test');
const { isProcessRunning } = require('../scripts/lib/process-group');

const REPO_ROOT = path.join(__dirname, '..');
const FIXTURE_OWNER_PIDS = [process.pid, process.ppid].map(String);

// Fixture child. Modes (argv[2]):
//   leak     - create a file and a directory in TMPDIR, never clean them, exit 0
//   fail     - same, then exit 3
//   hold     - announce READY, wait for the control file `release`, then exit 0
//   graceful - announce READY; on SIGINT/SIGTERM wait for the test to acknowledge the signal,
//              record whether TMPDIR still exists, then exit 0
//   stubborn - announce READY and ignore SIGINT/SIGTERM
//   descendant[-fail] - exit with an unref'ed listener still in the owned group
const FIXTURE = `
const fs = require('fs');
const path = require('path');
const mode = process.argv[2];
const control = process.argv[3];
const owners = process.argv.slice(4);
const tmp = process.env.TMPDIR;
const ready = () => {
  if (process.env.ADVANCE_RUN_DEADLINE === '1') fs.writeFileSync(path.join(control, 'ready'), '');
  console.log('READY ' + tmp);
};

// Watch the test worker and its Node test runner. The launcher and listener
// can outlive their immediate parents, and SIGKILL can leave control in place.
setInterval(() => {
  if (!fs.existsSync(control)) process.exit(0);
  for (const pid of owners) {
    try { process.kill(Number(pid), 0); }
    catch (error) { if (error.code === 'ESRCH') process.exit(0); }
  }
}, 250).unref();
setTimeout(() => process.exit(0), Number(process.env.FIXTURE_DEADLINE_MS) || 60000).unref();

if (mode === 'leak' || mode === 'fail') {
  fs.writeFileSync(path.join(tmp, 'forgotten.txt'), 'x');
  fs.mkdirSync(path.join(tmp, 'forgotten-dir'));
  process.exit(mode === 'fail' ? 3 : 0);
} else if (mode === 'hold') {
  fs.writeFileSync(path.join(tmp, 'fixture.txt'), 'x');
  ready();
  const timer = setInterval(() => {
    if (fs.existsSync(path.join(control, 'release'))) { clearInterval(timer); process.exit(0); }
  }, 20);
} else if (mode === 'graceful') {
  fs.writeFileSync(path.join(tmp, 'fixture.txt'), 'x');
  const stop = () => {
    console.log('SIGNALLED');
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(control, 'release'))) return;
      clearInterval(timer);
        fs.writeFileSync(path.join(control, 'witness'), fs.existsSync(tmp) ? 'root-present' : 'root-gone');
      process.exit(0);
    }, 5);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  setInterval(() => {}, 1000);
  ready();
} else if (mode === 'stubborn') {
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});
  fs.writeFileSync(path.join(control, 'group-pid'), String(process.pid));
  setInterval(() => {}, 1000);
  ready();
} else if (mode === 'descendant' || mode === 'descendant-fail') {
  const child = require('child_process').spawn(process.execPath, [__filename, 'listener', control, ...owners], { stdio: 'ignore' });
  child.unref();
  setInterval(() => {
    if (fs.existsSync(path.join(control, 'descendant.json'))) process.exit(mode === 'descendant-fail' ? 3 : 0);
  }, 10);
} else if (mode === 'listener') {
  const server = require('net').createServer();
  server.listen(0, '127.0.0.1', () => {
    // File existence is the parent's readiness signal: publish complete JSON
    // atomically so runner shutdown cannot interrupt the witness write.
    const witness = path.join(control, 'descendant.json');
    fs.writeFileSync(witness + '.tmp', JSON.stringify({ pid: process.pid, port: server.address().port, root: tmp }));
    fs.renameSync(witness + '.tmp', witness);
    ready();
  });
  setInterval(() => {
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'still-writing'), 'x');
  }, 10);
}
`;

// These cases start real Node processes, some with a short owned-run deadline.
const DEFAULT_CONCURRENCY = `--test-concurrency=${os.availableParallelism()}`;

describe('scripts/test.js runner lifecycle', { concurrency: 2 }, () => {
  /**
   * Per-test state: a private TMPDIR parent for the runners, a control directory
   * (fixture <-> test files, outside runner roots) and a launcher script.
   * Cleanup is registered on the test context, so tests can run concurrently.
   * @param {import('node:test').TestContext} t
   */
  function setup(t) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-parent-'));
    const control = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-control-'));
    /** @type {Set<import('node:child_process').ChildProcess>} */
    const spawned = new Set();
    fs.writeFileSync(path.join(control, 'fixture.js'), FIXTURE);
    const launcher = path.join(control, 'launch.js');
    fs.writeFileSync(launcher, `
      const { runOwned } = require(${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'test.js'))});
      const killGraceMs = Number(process.env.KILL_GRACE_MS) || 10000;
      let readiness;
      if (process.env.ADVANCE_RUN_DEADLINE === '1') {
        const { existsSync } = require('node:fs');
        const { mock } = require('node:test');
        mock.timers.enable({ apis: ['setTimeout'] });
        // Advance the runner's deadline only after the child has installed
        // its real signal handlers. Process startup uses the real clock.
        readiness = setInterval(() => {
          if (!existsSync(${JSON.stringify(path.join(control, 'ready'))})) return;
          clearInterval(readiness);
          mock.timers.tick(Number(process.env.CRITICAL_MASS_TEST_RUN_TIMEOUT_MS));
          if (process.argv[2] === 'stubborn') mock.timers.tick(killGraceMs);
        }, 10);
      }
      runOwned({
        childArgs: [${JSON.stringify(path.join(control, 'fixture.js'))}, process.argv[2], ${JSON.stringify(control)}, ...${JSON.stringify(FIXTURE_OWNER_PIDS)}],
        killGraceMs,
      }).then((code) => {
        clearInterval(readiness);
        process.exitCode = code;
      });
    `);

    t.after(() => {
      for (const proc of spawned) {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* gone */ }
        try { proc.kill('SIGKILL'); } catch { /* gone */ }
      }
      spawned.clear();
      const descendant = path.join(control, 'descendant.json');
      if (fs.existsSync(descendant)) {
        try { process.kill(JSON.parse(fs.readFileSync(descendant, 'utf8')).pid, 'SIGKILL'); } catch { /* gone */ }
      }
      fs.rmSync(parent, { recursive: true, force: true });
      fs.rmSync(control, { recursive: true, force: true });
    });

    /** Start the runner; resolves handles for output, readiness and exit. */
    function startRunner(args, overrides = {}) {
      /** @type {NodeJS.ProcessEnv} */
      const env = {
        ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent,
        CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '', ...overrides,
      };
      delete env.NODE_TEST_CONTEXT;
      const proc = spawn(process.execPath, args, {
        cwd: REPO_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      spawned.add(proc);
      let out = '';
      let err = '';
      const { promise: signalled, resolve: notifySignal } = Promise.withResolvers();
      const { promise: ready, resolve: notifyReady } = Promise.withResolvers();
      proc.stdout.on('data', (chunk) => {
        out += chunk;
        const match = out.match(/READY (\S+)/);
        if (match) notifyReady(match[1]);
        if (out.includes('SIGNALLED')) notifySignal(true);
      });
      proc.stderr.on('data', (chunk) => { err += chunk; });
      const exit = new Promise((resolve) => proc.on('close', (code, signal) => resolve({ code, signal })));
      return {
        proc, ready, exit, signalled: Promise.race([signalled, exit.then(() => false)]),
        stdout: () => out, stderr: () => err,
      };
    }

    const start = (mode, env = {}) => startRunner([launcher, mode], env);

    const ownedRoots = () => fs.readdirSync(parent).filter((name) => name.startsWith(ROOT_PREFIX));

    return { parent, control, spawned, startRunner, start, ownedRoots };
  }

  it('removes the owned root after success even when the child forgot its fixtures', { timeout: 10000 }, async (t) => {
    const { ownedRoots, parent, start } = setup(t);
    const sentinel = path.join(parent, 'pre-existing-fixture');
    fs.mkdirSync(sentinel);
    const run = start('leak');
    assert.deepEqual(await run.exit, { code: 0, signal: null });
    assert.equal(run.stdout(), '');
    assert.equal(run.stderr(), '');
    assert.deepEqual(ownedRoots(), []);
    assert.ok(fs.existsSync(sentinel), 'pre-existing temp entries survive');
  });

  it('propagates a nonzero exit status and still removes the owned root', async (t) => {
    const { ownedRoots, start } = setup(t);
    const run = start('fail');
    assert.deepEqual(await run.exit, { code: 3, signal: null });
    assert.deepEqual(ownedRoots(), []);
  });

  for (const [mode, code] of [['descendant', 0], ['descendant-fail', 3]]) {
    it(`${mode}: stops a surviving listener before removing its root`, { timeout: 10000 }, async (t) => {
      const { control, ownedRoots, start } = setup(t);
      const run = start(mode);
      assert.deepEqual(await run.exit, { code, signal: null });
      const child = JSON.parse(fs.readFileSync(path.join(control, 'descendant.json'), 'utf8'));
      assert.equal(isProcessRunning(child.pid), false, 'owned descendant must already be stopped');
      assert.equal(fs.existsSync(child.root), false, 'descendant cannot recreate its deleted fixture root');
      assert.deepEqual(ownedRoots(), []);
      const socket = require('node:net').connect(child.port, '127.0.0.1');
      await assert.rejects(require('node:events').once(socket, 'connect'), { code: 'ECONNREFUSED' });
    });
  }

  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
    it(`${signal}: waits for the owned child to stop before removing its root`, async (t) => {
      const { control, parent, spawned, start } = setup(t);
      const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      spawned.add(bystander);
      const sentinel = path.join(parent, 'pre-existing-fixture');
      fs.mkdirSync(sentinel);

      const run = start('graceful');
      const root = await run.ready;
      assert.ok(fs.existsSync(root));
      run.proc.kill(signal);
      assert.equal(await run.signalled, true, 'child acknowledged the forwarded signal');
      assert.ok(fs.existsSync(root), 'root stays available during shutdown');
      fs.writeFileSync(path.join(control, 'release'), '');
      const result = await run.exit;

      assert.equal(result.code, 0, 'runner reports the child\'s own exit status after it stops');
      assert.equal(fs.readFileSync(path.join(control, 'witness'), 'utf8'), 'root-present',
        'child was still running with its root intact when it stopped');
      assert.equal(fs.existsSync(root), false, 'root removed after the child stopped');
      assert.ok(fs.existsSync(sentinel), 'pre-existing temp entries survive');
      assert.equal(bystander.exitCode, null);
      assert.equal(bystander.signalCode, null, 'unrelated process untouched');
    });
  }

  it('escalates to SIGKILL for a child that ignores the signal, then cleans up', async (t) => {
    const { start } = setup(t);
    const run = start('stubborn', { KILL_GRACE_MS: '50' });
    const root = await run.ready;
    run.proc.kill('SIGTERM');
    const result = await run.exit;
    assert.equal(result.code, 128 + os.constants.signals.SIGKILL);
    assert.equal(fs.existsSync(root), false);
  });

  it('bounds a stubborn child with the whole-run deadline and removes its process group', { timeout: 10000 }, async (t) => {
    const { control, ownedRoots, start } = setup(t);
    const run = start('stubborn', { KILL_GRACE_MS: '50', CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '1500', ADVANCE_RUN_DEADLINE: '1' });
    assert.deepEqual(await run.exit, { code: 128 + os.constants.signals.SIGKILL, signal: null });
    assert.equal(run.stderr(), 'test runner: run exceeded the 1500 ms limit\n');
    const pid = Number(fs.readFileSync(path.join(control, 'group-pid'), 'utf8'));
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    assert.deepEqual(ownedRoots(), []);
  });

  it('reports a failed run even when the child exits cleanly after deadline SIGTERM', { timeout: 10000 }, async (t) => {
    const { control, ownedRoots, start } = setup(t);
    const run = start('graceful', { CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '1500', ADVANCE_RUN_DEADLINE: '1' });
    assert.equal(await run.signalled, true);
    fs.writeFileSync(path.join(control, 'release'), '');
    assert.deepEqual(await run.exit, { code: 1, signal: null });
    assert.equal(run.stderr(), 'test runner: run exceeded the 1500 ms limit\n');
    assert.deepEqual(ownedRoots(), []);
  });

  it('allows opting out of the whole-run deadline', { timeout: 10000 }, async (t) => {
    const { control, ownedRoots, start } = setup(t);
    const run = start('hold', { CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '0' });
    const root = await Promise.race([run.ready, run.exit.then(() => assert.fail(run.stderr()))]);
    assert.ok(fs.existsSync(root));
    fs.writeFileSync(path.join(control, 'release'), '');
    assert.deepEqual(await run.exit, { code: 0, signal: null });
    assert.equal(run.stderr(), '');
    assert.deepEqual(ownedRoots(), []);
  });

  it('gives two simultaneous runs distinct roots and never cleans the sibling', async (t) => {
    const { control, ownedRoots, parent, start } = setup(t);
    const a = start('hold');
    const b = start('hold');
    const [rootA, rootB] = await Promise.all([a.ready, b.ready]);
    assert.notEqual(rootA, rootB);
    assert.equal(path.dirname(fs.realpathSync(rootA)), fs.realpathSync(parent));
    assert.equal(path.dirname(fs.realpathSync(rootB)), fs.realpathSync(parent));

    // Both children poll the same control file and exit once it appears.
    fs.writeFileSync(path.join(control, 'release'), '');
    const [resultA, resultB] = await Promise.all([a.exit, b.exit]);
    assert.equal(resultA.code, 0);
    assert.equal(resultB.code, 0);
    assert.deepEqual(ownedRoots(), []);
  });

  it('keeps the sibling root intact when one of two runs finishes first', async (t) => {
    const { control, start } = setup(t);
    const a = start('hold');
    const rootA = await a.ready;
    // B is a different mode so it outlives A's release.
    const b = start('graceful');
    const rootB = await b.ready;
    fs.writeFileSync(path.join(control, 'release'), '');
    assert.equal((await a.exit).code, 0);
    assert.equal(fs.existsSync(rootA), false);
    assert.ok(fs.existsSync(path.join(rootB, 'fixture.txt')), 'sibling fixture survives');
    b.proc.kill('SIGTERM');
    await b.exit;
    assert.equal(fs.existsSync(rootB), false);
  });

  it('preserves test selection, preloads and argument forwarding', (t) => {
    void t;
    const args = defaultChildArgs(['--test-name-pattern=foo']);
    assert.deepEqual(args.slice(0, 7), [
      '--require', './tests/quiet-console.js',
      '--require', './tests/isolated-data-root.js',
      '--require', './tests/skip-fsync.js',
      '--test',
    ]);
    assert.ok(args.includes(path.join('tests', 'test-runner.test.js')));
    assert.ok(args.filter((a) => a.endsWith('.test.js')).every((a) => a.startsWith('tests' + path.sep)));
    assert.equal(args[7], '--test-timeout=120000');
    assert.equal(args[8], '--test-name-pattern=foo', 'Node options must precede test file paths');
    assert.ok(args.some((arg) => arg === `--test-reporter=${path.join(REPO_ROOT, 'tests/helpers/quiet-reporter.js')}`));
    assert.ok(!defaultChildArgs(['--test-reporter=spec']).some((arg) => arg.includes('quiet-reporter')));
    const explicit = parseSelection([path.join(REPO_ROOT, 'tests')]);
    assert.deepEqual(args.filter((a) => a.endsWith('.test.js')), explicit.files);
    assert.equal(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts.test, 'node scripts/test.js');
  });

  it('positional files and directories replace the default list but keep preloads and options', (t) => {
    void t;
    const args = defaultChildArgs(['--test-name-pattern=foo', 'tests/runtime-env.test.js']);
    assert.deepEqual(args, [
      '--require', './tests/quiet-console.js',
      '--require', './tests/isolated-data-root.js',
      '--require', './tests/skip-fsync.js',
      '--test', '--test-timeout=120000', '--test-name-pattern=foo', DEFAULT_CONCURRENCY,
      `--test-reporter=${path.join(REPO_ROOT, 'tests/helpers/quiet-reporter.js')}`,
      path.join('tests', 'runtime-env.test.js'),
    ]);
    const abs = defaultChildArgs([path.join(REPO_ROOT, 'tests', 'runtime-env.test.js')]);
    assert.equal(abs.at(-1), path.join('tests', 'runtime-env.test.js'));
    const dir = parseSelection([path.join(REPO_ROOT, 'tests')]);
    assert.ok(dir.files.includes(path.join('tests', 'runtime-env.test.js')));
    assert.ok(dir.files.every((f) => f.endsWith('.test.js')));
    assert.equal(abs[abs.length - 2], `--test-reporter=${path.join(REPO_ROOT, 'tests/helpers/quiet-reporter.js')}`);
  });

  it('forwards an explicit per-test timeout and lets Node fail a pending test', { timeout: 10000 }, async (t) => {
    const { control, ownedRoots, startRunner } = setup(t);
    const fixture = path.join(control, 'pending.test.js');
    fs.writeFileSync(fixture, `
      require('node:test').test('never resolves', async (t) => {
        const keepAlive = setInterval(() => {}, 1000);
        t.after(() => clearInterval(keepAlive));
        await new Promise(() => {});
      });
    `);
    const fixtureArgs = ['--test-timeout', '50', '--test-reporter=tap', fixture];
    const childArgs = defaultChildArgs(fixtureArgs);
    assert.deepEqual(childArgs.slice(7), [...fixtureArgs.slice(0, -1), DEFAULT_CONCURRENCY, fixture]);
    assert.deepEqual(defaultChildArgs(['--test-timeout=50', fixture]).slice(7), [
      '--test-timeout=50', DEFAULT_CONCURRENCY, `--test-reporter=${path.join(REPO_ROOT, 'tests/helpers/quiet-reporter.js')}`, fixture,
    ]);
    const run = startRunner([path.join(REPO_ROOT, 'scripts/test.js'), ...fixtureArgs]);
    assert.deepEqual(await run.exit, { code: 1, signal: null });
    assert.match(run.stdout(), /test timed out after 50ms/);
    assert.equal(run.stderr(), '');
    assert.deepEqual(ownedRoots(), []);
  });

  it('keeps watch mode running beyond the configured limit', { timeout: 10000 }, async (t) => {
    const { control, ownedRoots, start, startRunner } = setup(t);
    const fixture = path.join(control, 'watch.test.js');
    fs.writeFileSync(fixture, `
      require('node:test').test('watch fixture', () => console.log('READY ' + process.env.TMPDIR));
    `);
    const run = startRunner([path.join(REPO_ROOT, 'scripts/test.js'), '--watch', fixture], {
      TEST_CONSOLE: '1', CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '100',
    });
    try {
      const root = await Promise.race([
        run.ready,
        run.exit.then(() => assert.fail(run.stderr())),
        delay(5000, undefined, { ref: false }).then(() => assert.fail('watch fixture did not start')),
      ]);
      await delay(150);
      assert.equal(run.proc.exitCode, null);
      assert.ok(fs.existsSync(root));
      assert.equal(run.stderr(), '');
    } finally {
      run.proc.kill('SIGTERM');
      await run.exit;
    }
    assert.deepEqual(ownedRoots(), []);
  });

  it('keeps non-path values as options and rejects a missing path', (t) => {
    void t;
    const sel = parseSelection(['--test-name-pattern', 'no such thing', 'tests/runtime-env.test.js']);
    assert.deepEqual(sel.options, ['--test-name-pattern', 'no such thing']);
    assert.equal(sel.files.length, 1);
    assert.match(parseSelection(['tests/nope.test.js']).error, /path not found/);
    assert.match(parseSelection(['tests/typo-dir']).error, /path not found/);
    assert.match(parseSelection(['docs']).error, /no \*\.test\.js files/);
    const valued = parseSelection(['--test-reporter', 'tests', '--require', './nope.js', 'tests/runtime-env.test.js']);
    assert.deepEqual(valued.options, ['--test-reporter', 'tests', '--require', './nope.js']);
    assert.deepEqual(valued.files, [path.join('tests', 'runtime-env.test.js')]);
    assert.equal(valued.error, undefined);
    assert.throws(() => defaultChildArgs(['tests/nope.test.js']), /path not found/);
  });

  it('the actual CLI accepts forwarded selection and reporter options', { timeout: 10000 }, async (t) => {
    const { control, ownedRoots, parent, spawned } = setup(t);
    const repo = path.join(control, 'option-repo');
    fs.mkdirSync(path.join(repo, 'scripts/lib'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests/nested'), { recursive: true });
    for (const file of ['scripts/test.js', 'scripts/check-install.js']) {
      fs.copyFileSync(path.join(REPO_ROOT, file), path.join(repo, file));
    }
    fs.writeFileSync(path.join(repo, 'package.json'), '{}');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts/lib/process-group.js'), path.join(repo, 'scripts/lib/process-group.js'));
    fs.writeFileSync(path.join(repo, 'tests/quiet-console.js'), '');
    fs.copyFileSync(path.join(REPO_ROOT, 'tests/isolated-data-root.js'), path.join(repo, 'tests/isolated-data-root.js'));
    fs.writeFileSync(path.join(repo, 'tests/skip-fsync.js'), '');
    fs.writeFileSync(path.join(repo, 'tests/nested/selection.test.js'), `
      const { test } = require('node:test');
      test('chosen', () => {
        // Concurrent test files must not share a data root.
        const dir = process.env.CRITICAL_MASS_DATA_DIR;
        if (require('path').basename(dir) !== 'pid-' + process.pid || !require('fs').statSync(dir).isDirectory()) {
          throw new Error('data root not isolated per test process: ' + dir);
        }
      });
      test('unselected', () => { throw new Error('filter was ignored'); });
    `);
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent };
    // This fixture represents a shell invocation, not a nested test worker.
    delete env.NODE_TEST_CONTEXT;
    const proc = spawn(process.execPath, [path.join(repo, 'scripts/test.js'), '--test-name-pattern=chosen', '--test-reporter=spec'], {
      cwd: repo,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawned.add(proc);
    let output = '';
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { output += chunk; });
    const [code] = await require('node:events').once(proc, 'close');
    assert.equal(code, 0, output);
    assert.match(output, /✔ chosen/);
    assert.doesNotMatch(output, /not ok|filter was ignored/);
    assert.match(output, /ℹ pass 1/);
    assert.match(output, /ℹ fail 0/);
    assert.deepEqual(ownedRoots(), []);
  });

  it('prints compact failure details and keeps load-time crashes visible', { timeout: 30000 }, async (t) => {
    const { control, startRunner } = setup(t);
    const fixture = path.join(control, 'failure.test.js');
    fs.writeFileSync(fixture, `
      const { test } = require('node:test');
      test('named assertion failure', () => { throw new Error('fixture assertion message'); });
    `);
    const run = startRunner([path.join(REPO_ROOT, 'scripts/test.js'), fixture]);
    assert.deepEqual(await run.exit, { code: 1, signal: null });
    assert.match(run.stdout(), /failure\.test\.js:\d+:\d+ — named assertion failure/);
    assert.match(run.stdout(), /fixture assertion message/);
    assert.match(run.stdout(), /at TestContext/);
    assert.match(run.stdout(), /Tests: 1, pass: 0, fail: 1/);
    assert.equal(run.stderr(), '');

    const crash = path.join(control, 'crash.test.js');
    fs.writeFileSync(crash, "throw new Error('fixture load crash');\n");
    const crashed = startRunner([path.join(REPO_ROOT, 'scripts/test.js'), crash]);
    assert.deepEqual(await crashed.exit, { code: 1, signal: null });
    assert.match(crashed.stdout(), /crash\.test\.js/);
    assert.match(crashed.stdout(), /fixture load crash/);
    assert.match(crashed.stdout(), /Tests: 1, pass: 0, fail: 1/);
  });

  it('labels a failure with the suite chain of its own file when test ids collide across files', async () => {
    const quietReporter = require('./helpers/quiet-reporter');
    const failingFile = '/fixtures/failing-suite.test.js';
    const passingFile = '/fixtures/passing-suite.test.js';
    // Each file numbers its tests from 1, so both files use testId 1 and 2. The
    // passing file enqueues last, so an id-only lookup would name the failure after it.
    async function* events() {
      yield { type: 'test:enqueue', data: { testId: 1, parentId: 0, name: 'failing suite', entryFile: failingFile } };
      yield { type: 'test:enqueue', data: { testId: 2, parentId: 1, name: 'breaks here', entryFile: failingFile } };
      yield { type: 'test:enqueue', data: { testId: 1, parentId: 0, name: 'passing suite', entryFile: passingFile } };
      yield { type: 'test:enqueue', data: { testId: 2, parentId: 1, name: 'passes quietly', entryFile: passingFile } };
      yield {
        type: 'test:fail',
        data: { testId: 2, parentId: 1, name: 'breaks here', entryFile: failingFile, line: 3, column: 5, details: { error: { message: 'fixture chain failure' } } },
      };
    }
    let output = '';
    for await (const chunk of quietReporter(events())) output += chunk;
    assert.match(output, /^✖ \/fixtures\/failing-suite\.test\.js:3:5 — failing suite > breaks here$/m);
    assert.doesNotMatch(output, /passing suite/);
  });
});
