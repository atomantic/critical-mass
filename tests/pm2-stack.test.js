const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { main, checkPort } = require('../scripts/pm2-stack');
const { upgrade } = require('../scripts/upgrade');
const { DATA_DIR } = require('../src/config/paths');

const repo = path.resolve(__dirname, '..');
const commands = require('../package.json').scripts;
// Real-process cases run each stub call as a separate Node process; on a loaded host a single start
// can take seconds, so the budget is generous. A real hang still hits this limit and fails with a timeout message.
const SPAWN_TIMEOUT_MS = 120000;
const TEST_TIMEOUT_MS = 300000;
const PORTS = { API: 5570, UI: 5571, COINBASE_IPC: 5572, GEMINI_IPC: 5573, CRYPTOCOM_IPC: 5574 };
const placementLock = path.join('coinbase', 'BTC-USDC', 'placement-intents.json.lock');
const names = ['critical-mass', 'critical-mass-coinbase', 'critical-mass-gemini', 'critical-mass-cryptocom', 'critical-mass-ui'];

/**
 * In-process stand-in for the PM2 CLI, injected into main() as its command
 * runner. Mirrors the executable stub used by the real-process cases below (same scenarios,
 * same state machine) but never spawns anything, so it can never reach a real PM2 daemon.
 */
function fakeTools(scenario, initial) {
  let state = [...initial, 'unrelated-app'].map((name, pm_id) => ({ name, pm_id, pid: pm_id + 100, pm2_env: { status: 'online' } }));
  const calls = [];
  const exit = (status, stdout = '') => ({ status, stdout });
  const run = (command, rawArgs) => {
    const args = rawArgs.filter(arg => arg !== '--silent');
    calls.push([command, ...args]);
    assert.equal(command, 'pm2', `unexpected command ${command}`);
    if (args[0] === 'jlist') return exit(0, scenario === 'bad-inventory' ? 'secret-fixture-value\n' : `${JSON.stringify(state)}\n`);
    if (scenario === 'stop-failure' && args[0] === 'stop') return exit(2);
    if (args[0] === 'stop') {
      const gatewayId = state.find(app => app.name === names[0])?.pm_id;
      if (args.includes(String(gatewayId)) && scenario === 'gateway-vanished') {
        state = state.filter(app => app.pm_id !== gatewayId);
      }
      if (args.includes(String(gatewayId)) && scenario === 'gateway-replaced') {
        state.push({ name: names[0], pm_id: 998, pid: 1098, pm2_env: { status: 'online' } });
      }
      if (!args.includes(String(gatewayId)) && scenario === 'gateway-relaunched-after-drain') {
        state.push({ name: names[0], pm_id: 999, pid: 1099, pm2_env: { status: 'online' } });
      }
      for (const app of state.filter(app => args.slice(1).includes(String(app.pm_id)))) {
        if (scenario === 'gateway-still-running' && app.name === 'critical-mass') continue;
        app.pid = 0; app.pm2_env.status = 'stopped';
      }
    }
    if (args[0] === 'delete') {
      state = state.filter(app => !args.slice(1).includes(String(app.pm_id)));
      if (scenario === 'writer-appears-after-delete') {
        state.push({ name: names[1], pm_id: 999, pid: 1099, pm2_env: { status: 'online' } });
      }
    }
    if (args[0] === 'start') {
      if (scenario === 'engine-start-failure') return exit(2);
      for (const name of args[args.indexOf('--only') + 1].split(',')) {
        const pm_id = Math.max(-1, ...state.map(app => app.pm_id)) + 1;
        state.push({ name, pm_id, pid: pm_id + 100, pm2_env: { status: scenario === 'errored-start' ? 'errored' : 'online' } });
      }
    }
    return exit(0);
  };
  return { run, calls, get state() { return state; } };
}

/** Drive main() in-process against the fake tools, reporting what the CLI would: exit status and stderr. */
async function run(action = 'start', scenario = '', initial = names) {
  const tools = fakeTools(scenario, initial);
  let stderr = '';
  let status = 0;
  const checked = [];
  const probe = async (port) => {
    checked.push(port);
    if (scenario === 'occupied-port') throw new Error('Fixture port is occupied');
  };
  try {
    await main(action, { run: tools.run, ports: scenario === 'invalid-port' ? { ...PORTS, API: -1 } : PORTS, probe });
  }
  catch (error) { status = 1; stderr += `${error.message}\n`; }
  return { status, stderr, stdout: '', checked, calls: tools.calls, state: tools.state };
}

// Fixture ports come from 20000-32000, below the range the OS hands out to ephemeral listeners,
// starting at a random offset. A candidate is kept only if the stack's own probe finds it free,
// and never if this process already handed it to an earlier run (the probe does not hold the port).
const handedOutFixturePorts = new Set();
async function freeFixturePorts(count) {
  const low = 20000;
  const span = 12000;
  const start = Math.floor(Math.random() * span);
  const ports = [];
  for (let i = 0; i < span && ports.length < count; i++) {
    const port = low + ((start + i) % span);
    if (handedOutFixturePorts.has(port)) continue;
    try { await checkPort(port); ports.push(port); handedOutFixturePorts.add(port); }
    catch { /* occupied; try the next candidate */ }
  }
  if (ports.length < count) throw new Error(`Could not find ${count} free fixture ports in ${low}-${low + span}`);
  return ports;
}

// Real-process harness: runs the advertised npm script text through /bin/sh against executable
// a PM2 stub in a throwaway root (never the real pm2).
async function runReal(t, command = 'start', scenario = '', initial = names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm2-stack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['scripts/pm2-stack.js', 'ecosystem.config.cjs', 'src/runtime-env.js', 'src/config/exchanges.js', 'src/storage/file-lock.js', 'src/config/paths.js']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(repo, file), path.join(root, file));
  }
  const dataDir = path.join(root, 'custom-data');
  const lock = path.join(dataDir, placementLock);
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: 'old-container' }));
  fs.writeFileSync(path.join(root, '.env'), `CRITICAL_MASS_DATA_DIR=${dataDir}\n`);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  // Include a completely unrelated PM2 workload; it must never be stopped.
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify([...initial, 'unrelated-app'].map((name, pm_id) => ({
    name, pm_id, pid: pm_id + 100, pm2_env: { status: 'online' },
  }))));
  const stub = `#!${process.execPath}
    const fs = require('node:fs');
    const args = process.argv.slice(2).filter(arg => arg !== '--silent');
    const scenario = process.env.SCENARIO;
    const lock = ${JSON.stringify(lock)};
    const log = 'calls.jsonl';
    fs.appendFileSync(log, JSON.stringify(['pm2', ...args]) + '\\n');
    let state = JSON.parse(fs.readFileSync('state.json'));
    if (args[0] === 'jlist') {
      if (scenario === 'bad-inventory') { console.log('secret-fixture-value'); process.exit(0); }
      console.log(JSON.stringify(state)); process.exit(0);
    }
    if (scenario === 'stop-failure' && args[0] === 'stop') process.exit(2);
    if (args[0] === 'stop') {
      if (!fs.existsSync(lock)) process.exit(3);
      for (const app of state.filter(app => args.slice(1).includes(String(app.pm_id)))) {
        if (scenario === 'gateway-still-running' && app.name === 'critical-mass') continue;
        app.pid = 0; app.pm2_env.status = 'stopped';
      }
    }
    if (args[0] === 'delete') state = state.filter(app => !args.slice(1).includes(String(app.pm_id)));
    if (args[0] === 'start') {
      if (fs.existsSync(lock)) process.exit(4);
      if (scenario === 'engine-start-failure') process.exit(2);
      const selected = args[args.indexOf('--only') + 1].split(',');
      for (const name of selected) {
        const pm_id = Math.max(-1, ...state.map(app => app.pm_id)) + 1;
        state.push({ name, pm_id, pid: pm_id + 100, pm2_env: { status: scenario === 'errored-start' ? 'errored' : 'online' } });
      }
    }
    fs.writeFileSync('state.json', JSON.stringify(state));
  `;
  fs.writeFileSync(path.join(bin, 'pm2'), stub, { mode: 0o755 });
  if (command !== 'pm2:stop') {
    const fixturePorts = await freeFixturePorts(Object.keys(PORTS).length);
    const replacements = Object.fromEntries(Object.values(PORTS).map((port, i) => [port, fixturePorts[i]]));
    for (const file of ['ecosystem.config.cjs', 'src/config/exchanges.js']) {
      const fixture = path.join(root, file);
      fs.writeFileSync(fixture, fs.readFileSync(fixture, 'utf8').replace(/\b557[0-4]\b/g, port => replacements[port]));
    }
  }
  const result = await new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', commands[command]], {
      cwd: root,
      env: { PATH: bin + path.delimiter + path.dirname(process.execPath), SCENARIO: scenario },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`pm2-stack "${command}" (scenario "${scenario || 'default'}") timed out after ${SPAWN_TIMEOUT_MS}ms`));
    }, SPAWN_TIMEOUT_MS);
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  const calls = fs.existsSync(path.join(root, 'calls.jsonl'))
    ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { ...result, calls, lock, lockExists: fs.existsSync(lock), state: JSON.parse(fs.readFileSync(path.join(root, 'state.json'))) };
}

test('npm start confirms gateway stop before engines, recreates in dependency order, and saves only this stack', { timeout: TEST_TIMEOUT_MS }, async () => {
  const result = await run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.filter(call => call[0] === 'pm2' && call[1] !== 'jlist'), [
    ['pm2', 'stop', '0'],
    ['pm2', 'stop', '1', '2', '3', '4'],
    ['pm2', 'delete', '0', '1', '2', '3', '4'],
    ['pm2', 'start', 'ecosystem.config.cjs', '--only', names.slice(1, 4).join(',')],
    ['pm2', 'start', 'ecosystem.config.cjs', '--only', names[0]],
    ['pm2', 'save'],
  ]);
  assert.equal(result.state.find(app => app.name === 'unrelated-app').pid, 105);
  assert.deepEqual(result.checked, [5570, 5572, 5573, 5574]);
  assert.ok(result.state.every(app => app.name !== 'critical-mass-ui'));
});

test('fresh and partial native installations start without treating absent processes as a stop failure', { timeout: TEST_TIMEOUT_MS }, async () => {
  for (const initial of [[], ['critical-mass-gemini']]) {
    const result = await run('start', '', initial);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.state.filter(app => names.includes(app.name)).length, 4);
  }
});

test('each distinct advertised PM2 action uses ordered stop; stop preserves registrations (real processes)', { timeout: TEST_TIMEOUT_MS }, async t => {
  const results = await Promise.all(['pm2:start', 'pm2:stop'].map(async command => [command, await runReal(t, command)]));
  for (const [command, result] of results) {
    assert.equal(result.status, 0, result.stderr);
    const mutations = result.calls.filter(call => call[0] === 'pm2' && call[1] !== 'jlist');
    assert.deepEqual(mutations.slice(0, 2), [['pm2', 'stop', '0'], ['pm2', 'stop', '1', '2', '3', '4']]);
    if (command === 'pm2:stop') {
      assert.equal(mutations.length, 2);
      assert.equal(result.lockExists, true);
      assert.equal(result.state.filter(app => names.includes(app.name) && app.pm2_env.status === 'stopped').length, 5);
    } else {
      assert.equal(result.lockExists, false);
      assert.ok(result.stdout.includes(`Cleared stale lock at cold start: ${result.lock}`));
    }
  }
});

test('npm scripts map to the stack script actions and the in-process runner sees the same ordered stop', { timeout: TEST_TIMEOUT_MS }, async () => {
  for (const command of ['start', 'pm2:start', 'pm2:restart']) assert.equal(commands[command], 'node scripts/pm2-stack.js start');
  assert.equal(commands['pm2:stop'], 'node scripts/pm2-stack.js stop');
  for (const action of ['start', 'stop']) {
    const mutations = (await run(action)).calls.filter(call => call[0] === 'pm2' && call[1] !== 'jlist');
    assert.deepEqual(mutations.slice(0, 2), [['pm2', 'stop', '0'], ['pm2', 'stop', '1', '2', '3', '4']]);
    if (action === 'stop') assert.equal(mutations.length, 2);
  }
});

test('failed or unconfirmed gateway stop leaves engines running and never deletes or starts', { timeout: TEST_TIMEOUT_MS }, async () => {
  for (const scenario of ['stop-failure', 'gateway-still-running', 'gateway-vanished', 'gateway-replaced']) {
    const result = await run('start', scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(result.calls.filter(call => call[0] === 'pm2' && call[1] !== 'jlist'), [['pm2', 'stop', '0']]);
    assert.ok(result.state.filter(app => names.slice(1, 4).includes(app.name)).every(app => app.pid > 0));
  }
});

test('does not delete registrations or restart when a gateway appears during the engine drain', async () => {
  for (const operation of ['start', 'stop']) {
    const result = await run(operation, 'gateway-relaunched-after-drain');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not confirm Critical Mass stopped/);
    assert.equal(result.calls.some(call => ['delete', 'start', 'save'].includes(call[1])), false);
  }
});

test('does not cold-start if a writer appears after deleting stopped registrations', async () => {
  const result = await run('start', 'writer-appears-after-delete');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not confirm Critical Mass stopped/);
  assert.equal(result.calls.some(call => ['start', 'save'].includes(call[1])), false);
});

test('unreadable inventory and invalid port configuration fail before any process mutation', { timeout: TEST_TIMEOUT_MS }, async () => {
  for (const scenario of ['bad-inventory', 'invalid-port']) {
    const result = await run('start', scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.calls.some(call => call[0] === 'pm2' && call[1] !== 'jlist'), false);
    assert.equal(result.stderr.includes('secret-fixture-value'), false);
  }
});

test('unreadable inventory leaks no inventory output through a real process', { timeout: TEST_TIMEOUT_MS }, async t => {
  const result = await runReal(t, 'start', 'bad-inventory');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.calls.some(call => call[0] === 'pm2' && call[1] !== 'jlist'), false);
  assert.equal((result.stdout + result.stderr).includes('secret-fixture-value'), false);
});

test('occupied ports or failed starts cannot save a broken process list', { timeout: TEST_TIMEOUT_MS }, async () => {
  for (const scenario of ['occupied-port', 'engine-start-failure', 'errored-start']) {
    const result = await run('start', scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.calls.some(call => call[1] === 'save'), false);
    if (scenario === 'occupied-port') assert.equal(result.calls.some(call => call[1] === 'start'), false);
    if (scenario !== 'occupied-port') assert.equal(result.calls.filter(call => call[1] === 'start').length, 1);
  }
});

test('native start leaves a legacy PM2 log rotation module untouched', async () => {
  const result = await run('start', '', [...names, 'pm2-logrotate']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.some(call => ['install', 'set', 'restart'].includes(call[1])), false);
  assert.deepEqual(result.state.find(app => app.name === 'pm2-logrotate'), {
    name: 'pm2-logrotate', pm_id: 5, pid: 105, pm2_env: { status: 'online' },
  });
});

test('the Node port probe detects a live listener and releases an available port', async () => {
  const listener = createServer().listen(0);
  await once(listener, 'listening');
  const { port } = listener.address();
  try {
    await assert.rejects(checkPort(port), /occupied/);
  } finally {
    await new Promise(resolve => listener.close(resolve));
  }
  await checkPort(0);
});


const upgradeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-git-'));
after(() => fs.rmSync(upgradeRoot, { recursive: true, force: true }));
const RUNTIME_CHANGE = ['src/regime/regime-engine.js', 'package-lock.json', 'admin/package-lock.json'];

function upgradeFixture({ dirty = false, failingCommand, scenario = '', inspect = () => {}, intercept = () => undefined,
  changed = RUNTIME_CHANGE, head = 'old', pending = null, backupResult = { success: true, filename: 'backup-fixture.zip' } } = {}) {
  const pm2 = fakeTools(scenario, names);
  const calls = [];
  const logs = [];
  const gitDir = fs.mkdtempSync(path.join(upgradeRoot, 'fixture-'));
  const marker = path.join(gitDir, 'pending.json');
  if (pending) fs.writeFileSync(marker, JSON.stringify(pending));
  const run = (program, args) => {
    const call = [program, ...args.filter(arg => arg !== '--silent')];
    calls.push(call);
    inspect(call);
    const intercepted = intercept(call);
    if (intercepted) return intercepted;
    if (program === 'pm2') return pm2.run(program, args);
    if (call.join(' ') === failingCommand) return { status: 1, stdout: '' };
    const git = program === 'git' ? call.slice(1).join(' ') : '';
    if (git === 'rev-parse HEAD @{upstream}') return { status: 0, stdout: `${head}\nnew\n` };
    if (git.startsWith('rev-parse --git-path')) return { status: 0, stdout: `${marker}\n` };
    if (git.startsWith('diff ')) return { status: 0, stdout: changed.map(file => `${file}\0`).join('') };
    return { status: 0, stdout: dirty && args[0] === 'status' ? ' M package.json\n' : '' };
  };
  const backup = async () => { calls.push(['backup']); return backupResult; };
  return {
    calls,
    logs,
    get pending() { return fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : null; },
    run: () => upgrade({ run, probe: async () => {}, backup, log: message => logs.push(message) }),
    get state() { return pm2.state; },
  };
}

test('npm upgrade checks the branch, drains and rebuilds the stack, then reports the running version', async t => {
  assert.equal(commands.upgrade, 'node scripts/upgrade.js');
  const lock = path.join(DATA_DIR, placementLock);
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: 'old-container' }));
  t.after(() => fs.rmSync(lock, { recursive: true, force: true }));
  const fixture = upgradeFixture({
    inspect: ([program, action]) => {
      if (program === 'npm' && action === 'run') assert.equal(fs.existsSync(lock), true);
      if (program === 'pm2' && action === 'start') assert.equal(fs.existsSync(lock), false);
    },
  });
  await fixture.run();
  assert.deepEqual(fixture.calls.filter(call => call[1] !== 'jlist'), [
    ['git', 'rev-parse', '--git-path', 'critical-mass-upgrade-pending.json'],
    ['git', 'status', '--porcelain', '--untracked-files=no'],
    ['git', 'fetch', '--prune'],
    ['git', 'merge-base', '--is-ancestor', 'HEAD', '@{upstream}'],
    ['git', 'rev-parse', 'HEAD', '@{upstream}'],
    ['git', 'diff', '--name-only', '-z', '--no-renames', 'old', 'new'],
    ['pm2', 'stop', '0'],
    ['pm2', 'stop', '1', '2', '3', '4'],
    ['backup'],
    ['git', 'merge', '--ff-only', 'new'],
    ['npm', 'ci'],
    ['npm', 'ci', '--prefix', 'admin'],
    ['npm', 'run', 'build'],
    ['pm2', 'delete', '0', '1', '2', '3', '4'],
    ['pm2', 'start', 'ecosystem.config.cjs', '--only', names.slice(1, 4).join(',')],
    ['pm2', 'start', 'ecosystem.config.cjs', '--only', names[0]],
    ['pm2', 'save'],
  ]);
  assert.equal(fixture.pending, null);
  assert.match(fixture.logs.splice(1, 1)[0], /^The stack was stopped for \d+s\.$/);
  assert.deepEqual(fixture.logs, [
    'Backed up data to backup-fixture.zip.',
    `Critical Mass v${require('../package.json').version} is running.`,
    'Check fund status on the dashboard.',
  ]);
});

test('npm upgrade runs both installs concurrently and waits for both before reporting a failure', async () => {
  const finish = [];
  const fixture = upgradeFixture({
    intercept: ([program, action]) => program === 'npm' && action === 'ci'
      ? (() => { const { promise, resolve } = Promise.withResolvers(); finish.push(resolve); return promise; })()
      : undefined,
  });
  let settled = false;
  const upgrading = assert.rejects(fixture.run().finally(() => { settled = true; }), /root dependencies/);
  const deadline = Date.now() + 5000;
  while (finish.length < 2 && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  if (finish.length < 2) finish.forEach(resolve => resolve({ status: 1 }));
  assert.equal(finish.length, 2, 'the admin install must start while the root install is still running');
  finish[0]({ status: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'the admin install is still running');
  finish[1]({ status: 0 });
  await upgrading;
  assert.equal(fixture.calls.some(call => call[1] === 'run' || call[1] === 'start'), false);
});

test('npm upgrade refuses dirty tracked files and a non-fast-forward branch before touching PM2', async () => {
  for (const [options, reason] of [
    [{ dirty: true }, /tracked changes/],
    [{ failingCommand: 'git merge-base --is-ancestor HEAD @{upstream}' }, /can fast-forward/],
  ]) {
    const fixture = upgradeFixture(options);
    await assert.rejects(fixture.run(), reason);
    assert.equal(fixture.calls.some(([program]) => program === 'pm2'), false);
    assert.deepEqual(fixture.logs, []);
  }
});

test('npm upgrade leaves the stack stopped and reports the failed step and recovery command', async () => {
  for (const [failingCommand, reason] of [
    ['git merge --ff-only new', /git merge --ff-only failed/],
    ['npm ci', /root dependencies/],
    ['npm ci --prefix admin', /admin dependencies/],
    ['npm run build', /Building the admin UI/],
  ]) {
    const fixture = upgradeFixture({ failingCommand });
    await assert.rejects(fixture.run(), error => {
      assert.match(error.message, reason);
      assert.match(error.message, /stack is stopped.*npm start/);
      return true;
    });
    assert.equal(fixture.calls.some(call => call[1] === 'start' || call[1] === 'save'), false);
    assert.ok(fixture.state.filter(app => names.includes(app.name)).every(app => app.pid === 0));
    assert.deepEqual(fixture.logs, ['Backed up data to backup-fixture.zip.']);
    assert.deepEqual(fixture.pending, RUNTIME_CHANGE);
  }
});

test('npm upgrade stops partially started processes after online verification fails', async () => {
  const fixture = upgradeFixture({ scenario: 'errored-start' });
  await assert.rejects(fixture.run(), /Could not finish starting.*stack is stopped.*npm start/);
  assert.equal(fixture.calls.filter(call => call[1] === 'start').length, 1);
  assert.equal(fixture.calls.some(call => call[1] === 'save'), false);
  assert.ok(fixture.state.filter(app => names.includes(app.name)).every(app => app.pid === 0));
  assert.deepEqual(fixture.logs, ['Backed up data to backup-fixture.zip.']);
});

test('npm upgrade does nothing to an already current checkout', async () => {
  const fixture = upgradeFixture({ head: 'new' });
  await fixture.run();
  assert.equal(fixture.calls.every(([program]) => program === 'git'), true);
  assert.equal(fixture.calls.some(call => call[1] === 'merge'), false);
  assert.equal(fixture.pending, null);
  assert.deepEqual(fixture.logs, ['Already up to date.']);
});

test('npm upgrade leaves the stack running when only UI, docs or test files changed', async () => {
  for (const [changed, expected] of [
    [['admin/src/App.jsx', 'docs/a.md', '.changelog/RELEASE.md'], ['npm run build']],
    [['admin/package-lock.json'], ['npm ci --prefix admin', 'npm run build']],
    [['README.md', 'tests/a.test.js', '.github/workflows/ci.yml'], []],
    [['Dockerfile', 'docker/pm2/package-lock.json', 'umbrel/umbrel-app.yml', '.quality.json'], []],
    [['scripts/container-supervisor.js', 'scripts/scan-image.sh', 'scripts/lib/perf-cdp.js', 'scripts/check.js'], []],
  ]) {
    const fixture = upgradeFixture({ changed });
    await fixture.run();
    assert.deepEqual(fixture.calls.filter(([program]) => program === 'npm').map(call => call.join(' ')), expected);
    assert.equal(fixture.calls.some(([program]) => program === 'pm2' || program === 'backup'), false);
    assert.equal(fixture.pending, null);
  }
});

test('npm upgrade restarts the stack when the PM2 launcher or a runtime file changed', async () => {
  for (const changed of [['scripts/pm2-stack.js'], ['scripts/upgrade.js'], ['ecosystem.config.cjs'], ['shared/cycle-pairing.mjs']]) {
    const fixture = upgradeFixture({ changed });
    await fixture.run();
    assert.ok(fixture.calls.some(([program, action]) => program === 'pm2' && action === 'stop'), changed.join(' '));
    assert.ok(fixture.calls.some(([program, action]) => program === 'pm2' && action === 'start'), changed.join(' '));
  }
});

test('npm upgrade keeps engines running and the upgrade pending when a UI-only build fails', async () => {
  const fixture = upgradeFixture({ changed: ['admin/src/App.jsx'], failingCommand: 'npm run build' });
  await assert.rejects(fixture.run(), /Building the admin UI.*engines were not stopped/);
  assert.equal(fixture.calls.some(([program]) => program === 'pm2'), false);
  assert.deepEqual(fixture.pending, ['admin/src/App.jsx']);
});

test('npm upgrade installs only the dependency sets whose lockfile changed', async () => {
  const fixture = upgradeFixture({ changed: ['src/a.js'] });
  await fixture.run();
  assert.deepEqual(fixture.calls.filter(([program]) => program === 'npm'), [['npm', 'run', 'build']]);
});

test('npm upgrade redoes an unfinished upgrade, including work upstream has since reverted', async () => {
  for (const [head, changed] of [['new', []], ['old', ['docs/a.md']]]) {
    const fixture = upgradeFixture({ head, changed, pending: RUNTIME_CHANGE });
    await fixture.run();
    assert.ok(fixture.calls.some(call => call.join(' ') === 'npm ci'));
    assert.ok(fixture.calls.some(([program]) => program === 'pm2'));
    assert.equal(fixture.pending, null);
  }
});

test('npm upgrade refuses to overlap another upgrade', async () => {
  let second;
  const fixture = upgradeFixture({
    inspect: (call) => { if (call[0] === 'backup' || call.join(' ') === 'npm run build') second ??= fixture.run().catch(error => error); },
  });
  await fixture.run();
  assert.match((await second).message, /already running/);
  assert.equal(fixture.calls.filter(call => call[1] === 'merge').length, 1);
  await fixture.run();
});

test('npm upgrade does not pull when the backup fails', async () => {
  const fixture = upgradeFixture({ backupResult: { success: false, error: 'disk full' } });
  await assert.rejects(fixture.run(), /disk full.*stack is stopped/);
  assert.equal(fixture.calls.some(call => call[1] === 'merge'), false);
});
