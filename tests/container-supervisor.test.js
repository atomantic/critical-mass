const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { gunzipSync } = require('node:zlib');
const { createSupervisor, EXIT_NOTHING_RUNNING } = require('../scripts/container-supervisor');
const { createLogRotator } = require('../src/gateway/log-rotator');
const { EXIT_STARTUP_REFUSED } = require('../src/config/layout-preflight');
const { apps: ecosystemApps } = require('../ecosystem.config.cjs');
const { useVirtualClock, settle } = require('./virtual-clock');

const GATEWAY = 'critical-mass';
const ENGINES = ['critical-mass-coinbase', 'critical-mass-gemini', 'critical-mass-cryptocom'];
const GIB = 1024 ** 3;

/**
 * Supervisor over the real ecosystem settings with fake children and virtual
 * time. `events` records every spawn, signal and exit in order.
 */
const setup = (t, { env = {}, rss = () => 0 } = {}) => {
  const clock = useVirtualClock(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'container-supervisor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'logs'));
  const apps = ecosystemApps
    .filter(({ name }) => name !== 'critical-mass-ui')
    .map((app) => ({ ...app, cwd: root, env: { ...app.env, ...env } }));
  const names = new Map(apps.map((app) => [app.env.EXCHANGE_NAME, app.name]));

  const events = [];
  const children = new Map(); // name -> every child spawned for it
  let nextPid = 100;
  let spawnError = null;
  const spawnFn = (command, args, options) => {
    if (spawnError) throw spawnError;
    const name = names.get(options.env.EXCHANGE_NAME);
    const child = Object.assign(new EventEmitter(), {
      name, command, args, options, pid: nextPid++, stdout: new PassThrough(), stderr: new PassThrough(),
      kill: (signal) => { events.push(`${signal} ${name}`); return true; },
      exit: (code, signal = null) => {
        events.push(`exit ${name}`);
        child.emit('exit', code, signal);
        child.stdout.destroy();
        child.stderr.destroy();
      },
    });
    events.push(`spawn ${name}`);
    children.set(name, [...(children.get(name) ?? []), child]);
    return child;
  };
  const latest = (name) => children.get(name).at(-1);

  const output = { stdout: '', stderr: '', queued: 0 };
  const statusFile = path.join(root, 'status.json');
  const supervisor = createSupervisor({
    apps, spawnFn, statusFile, readRssBytes: rss,
    killGroup: (pid) => {
      const child = [...children.values()].flat().find((candidate) => candidate.pid === pid);
      events.push(`SIGKILL ${child.name}`);
    },
    stdout: { write: (text) => { output.stdout += text; }, get writableLength() { return output.queued; } },
    stderr: { write: (text) => { output.stderr += text; }, writableLength: 0 },
  });
  let exitCode;
  supervisor.done.then((code) => { exitCode = code; });
  const status = (name) => JSON.parse(fs.readFileSync(statusFile, 'utf8')).apps.find((app) => app.name === name);
  const logFile = (name, stream = 'out') => path.join(root, 'logs', `${name}-${stream}.log`);
  return {
    clock, root, events, children, latest, output, statusFile, supervisor, status, logFile,
    exitCode: () => exitCode, failSpawns: (error) => { spawnError = error; },
    readLog: (name, stream) => fs.readFileSync(logFile(name, stream), 'utf8'),
  };
};

describe('container supervisor start', () => {
  it('starts every engine before the gateway, each as its own process group', (t) => {
    const { supervisor, events, latest, status } = setup(t);
    supervisor.start();
    assert.deepEqual(events, [...ENGINES, GATEWAY].map((name) => `spawn ${name}`));
    const engine = latest('critical-mass-gemini');
    assert.equal(engine.command, process.execPath);
    assert.deepEqual(engine.args, ['engines/exchange-engine.js']);
    assert.deepEqual(engine.options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.deepEqual(latest(GATEWAY).args, ['server.js']);
    assert.deepEqual(latest(GATEWAY).options.stdio, ['ignore', 'pipe', 'pipe', 'ipc']);
    for (const name of [...ENGINES, GATEWAY]) {
      assert.equal(latest(name).options.detached, true, name);
      assert.deepEqual([status(name).status, status(name).restarts, status(name).pid], ['online', 0, latest(name).pid]);
    }
  });

  it('passes the app settings as strings and leaves out undefined ones', (t) => {
    const { supervisor, latest } = setup(t, { env: { UNSET_SETTING: undefined } });
    supervisor.start();
    const { env } = latest(GATEWAY).options;
    assert.equal('UNSET_SETTING' in env, false);
    assert.equal(env.PORT, '5570');
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.CRITICAL_MASS_SUPERVISOR, '1');
  });

  it('writes a status file without environment values', (t) => {
    const { supervisor, statusFile } = setup(t, { env: { OPERATOR_BOOTSTRAP_SECRET: 'do-not-write-this' } });
    supervisor.start();
    const text = fs.readFileSync(statusFile, 'utf8');
    assert.doesNotMatch(text, /do-not-write-this/);
    assert.deepEqual(Object.keys(JSON.parse(text).apps[0]), ['name', 'status', 'pid', 'restarts', 'startedAt']);
  });
});

describe('container supervisor logs', () => {
  it('timestamps each line, joins split lines and characters, and copies them to the container log', async (t) => {
    const { supervisor, latest, readLog, output } = setup(t);
    supervisor.start();
    assert.equal(readLog(GATEWAY, 'error'), '', 'every log file exists from the start');
    const child = latest('critical-mass-coinbase');
    const euro = Buffer.from('price 5 €\nsecond\npart');
    child.stdout.write(euro.subarray(0, 9)); // cuts the 3-byte euro sign
    child.stdout.write(euro.subarray(9));
    child.stderr.write('failed\n');
    await settle();
    const lines = readLog('critical-mass-coinbase').split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}: price 5 €$/);
    assert.match(lines[1], /: second$/);
    assert.match(readLog('critical-mass-coinbase', 'error'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}: failed\n$/);
    assert.match(output.stdout, /: price 5 €\n/);
    assert.match(output.stderr, /: failed\n/);

    child.stdout.end('ial'); // the process ends without a final newline
    await settle();
    assert.match(readLog('critical-mass-coinbase'), /: partial\n$/);
  });

  it('keeps appending from the start of the file after the gateway rotates it', async (t) => {
    const { supervisor, latest, readLog, logFile, root } = setup(t);
    supervisor.start();
    const child = latest('critical-mass-coinbase');
    child.stdout.write('before\n');
    await settle();
    const warnings = [];
    await createLogRotator({ files: [logFile('critical-mass-coinbase')], warn: (message) => warnings.push(message), maxSizeBytes: 1 }).tick();
    assert.equal(readLog('critical-mass-coinbase'), '');
    child.stdout.write('after\n');
    await settle();
    assert.match(readLog('critical-mass-coinbase'), /^[\d: -]+: after\n$/);
    const archive = fs.readdirSync(path.join(root, 'logs')).find((name) => name.endsWith('.gz'));
    assert.match(gunzipSync(fs.readFileSync(path.join(root, 'logs', archive))).toString(), /: before\n$/);
    assert.deepEqual(warnings, []);
  });

  it('holds a bounded amount of output for a container log that stops reading', async (t) => {
    const { supervisor, latest, output, readLog } = setup(t);
    supervisor.start();
    const child = latest('critical-mass-coinbase');
    output.queued = 1024 ** 2;
    child.stdout.write('while stalled\n');
    await settle();
    latest('critical-mass-gemini').exit(1); // the supervisor's own messages count too
    output.queued = 0;
    child.stdout.write('after\n');
    await settle();
    assert.doesNotMatch(output.stdout, /while stalled|exited with/);
    assert.match(output.stdout, /: after\n/);
    assert.match(readLog('critical-mass-coinbase'), /: while stalled\n.*: after\n$/);
  });

  it('keeps supervising after an output pipe fails, and does not wait for it on stop', async (t) => {
    const { supervisor, latest, output, status, exitCode } = setup(t);
    supervisor.start();
    latest('critical-mass-gemini').stdout.destroy(new Error('read EIO'));
    await settle();
    assert.match(output.stdout, /cannot read the output for .*critical-mass-gemini-out\.log: read EIO/);
    for (const name of [GATEWAY, ...ENGINES]) assert.equal(status(name).status, 'online');
    supervisor.stop('SIGTERM');
    latest(GATEWAY).exit(0);
    await settle();
    for (const name of ENGINES) latest(name).exit(0);
    await settle();
    assert.equal(exitCode(), 0);
  });

  it('writes a very long unfinished line in pieces', async (t) => {
    const { supervisor, latest, readLog } = setup(t);
    supervisor.start();
    latest('critical-mass-coinbase').stdout.write('x'.repeat(64 * 1024 + 1));
    await settle();
    assert.match(readLog('critical-mass-coinbase'), /: x{65537}\n$/);
  });

  it('keeps supervising while a log file cannot be written, and reports it once', async (t) => {
    const { supervisor, latest, status, output, logFile } = setup(t);
    fs.mkdirSync(logFile('critical-mass-gemini')); // appending to a directory fails
    supervisor.start();
    latest('critical-mass-gemini').stdout.write('one\n');
    await settle();
    latest('critical-mass-gemini').stdout.write('two\n');
    await settle();
    assert.equal(output.stderr.match(/cannot write/g).length, 1);
    assert.match(output.stdout, /: two\n/);
    assert.equal(status('critical-mass-gemini').status, 'online');
  });
});

describe('container supervisor restarts', () => {
  it('restarts a crashed process after restart_delay', async (t) => {
    const { supervisor, latest, children, clock, status } = setup(t);
    supervisor.start();
    latest('critical-mass-gemini').exit(1);
    assert.deepEqual([status('critical-mass-gemini').status, status('critical-mass-gemini').pid], ['waiting', null]);
    await clock.advance(4_950);
    assert.equal(children.get('critical-mass-gemini').length, 1);
    await clock.advance(50);
    assert.equal(children.get('critical-mass-gemini').length, 2);
    assert.deepEqual([status('critical-mass-gemini').status, status('critical-mass-gemini').restarts], ['online', 1]);
  });

  it(`leaves a process that exits ${EXIT_STARTUP_REFUSED} stopped`, async (t) => {
    const { supervisor, latest, children, clock, status, exitCode } = setup(t);
    supervisor.start();
    latest('critical-mass-gemini').exit(EXIT_STARTUP_REFUSED);
    await clock.advance(60_000, 1_000);
    assert.equal(children.get('critical-mass-gemini').length, 1);
    assert.equal(status('critical-mass-gemini').status, 'stopped');
    assert.equal(exitCode(), undefined, 'the other processes keep the container up');
  });

  it('gives up after max_restarts failed starts in a row', async (t) => {
    const { supervisor, latest, children, clock, status } = setup(t);
    supervisor.start();
    for (let i = 0; i < 10; i++) {
      latest('critical-mass-gemini').exit(1);
      await clock.advance(5_000, 1_000);
    }
    assert.equal(children.get('critical-mass-gemini').length, 10);
    assert.equal(status('critical-mass-gemini').status, 'errored');
    await clock.advance(60_000, 1_000);
    assert.equal(children.get('critical-mass-gemini').length, 10);
  });

  it('counts failed starts from zero again after a run of min_uptime', async (t) => {
    const { supervisor, latest, clock, status } = setup(t);
    supervisor.start();
    const crash = async (times) => {
      for (let i = 0; i < times; i++) {
        latest('critical-mass-gemini').exit(1);
        await clock.advance(5_000, 1_000);
      }
    };
    await crash(9);
    await clock.advance(10_000, 1_000);
    await crash(10); // the first of these follows the long run
    assert.equal(status('critical-mass-gemini').status, 'online');
    await crash(1);
    assert.equal(status('critical-mass-gemini').status, 'errored');
  });

  it('forgets failed starts when a requested restart ends a run of min_uptime', async (t) => {
    const { supervisor, latest, clock, status } = setup(t);
    supervisor.start();
    for (let i = 0; i < 9; i++) {
      latest(GATEWAY).exit(1);
      await clock.advance(5_000, 1_000);
    }
    await clock.advance(10_000, 1_000);
    latest(GATEWAY).emit('message', { type: 'restart' });
    latest(GATEWAY).exit(0);
    latest(GATEWAY).exit(1);
    assert.equal(status(GATEWAY).status, 'waiting');
  });

  it('retries when the system cannot start a process', async (t) => {
    const { supervisor, latest, children, clock, status, failSpawns } = setup(t);
    supervisor.start();
    failSpawns(new Error('spawn ENOMEM'));
    latest('critical-mass-gemini').exit(1);
    await clock.advance(5_000);
    assert.equal(status('critical-mass-gemini').status, 'waiting');
    failSpawns(null);
    await clock.advance(5_000);
    assert.equal(children.get('critical-mass-gemini').length, 2);
    assert.equal(status('critical-mass-gemini').status, 'online');

    // Node reports most spawn failures as an error event on a child without a pid.
    const child = latest('critical-mass-coinbase');
    child.pid = undefined;
    child.emit('error', new Error('spawn EAGAIN'));
    assert.equal(status('critical-mass-coinbase').status, 'waiting');
  });

  it('restarts a process over max_memory_restart and leaves the others alone', async (t) => {
    const over = new Set();
    const { supervisor, latest, clock, events, status } = setup(t, { rss: (pid) => (over.has(pid) ? 4 * GIB + 1 : 4 * GIB) });
    supervisor.start();
    await clock.advance(30_000, 1_000);
    events.length = 0;
    over.add(latest('critical-mass-gemini').pid);
    await clock.advance(30_000, 1_000);
    assert.deepEqual(events, ['SIGTERM critical-mass-gemini']);
    latest('critical-mass-gemini').exit(0);
    assert.deepEqual(events.slice(1), ['exit critical-mass-gemini', 'spawn critical-mass-gemini']);
    assert.equal(status('critical-mass-gemini').restarts, 1);
  });

  it('restarts only the gateway when it asks, as often as it asks', async (t) => {
    const { supervisor, latest, clock, events, status } = setup(t);
    supervisor.start();
    events.length = 0;
    for (let i = 0; i < 12; i++) {
      latest(GATEWAY).emit('message', { type: 'restart' });
      latest(GATEWAY).emit('message', { type: 'restart' });
      latest(GATEWAY).exit(0);
    }
    assert.deepEqual(events.slice(0, 3), [`SIGTERM ${GATEWAY}`, `exit ${GATEWAY}`, `spawn ${GATEWAY}`]);
    assert.equal(events.length, 36);
    assert.deepEqual([status(GATEWAY).status, status(GATEWAY).restarts], ['online', 12]);
    await clock.advance(60_000, 1_000);
    assert.equal(events.length, 36, 'the finished restarts leave no kill timer behind');
  });

  it('kills a gateway that does not exit within kill_timeout, then starts it again', async (t) => {
    const { supervisor, latest, clock, events } = setup(t);
    supervisor.start();
    events.length = 0;
    latest(GATEWAY).emit('message', { type: 'restart' });
    await clock.advance(34_000, 1_000);
    assert.deepEqual(events, [`SIGTERM ${GATEWAY}`]);
    await clock.advance(1_000);
    latest(GATEWAY).exit(null, 'SIGKILL');
    assert.deepEqual(events.slice(1), [`SIGKILL ${GATEWAY}`, `exit ${GATEWAY}`, `spawn ${GATEWAY}`]);
  });

  it('exits non-zero once every process is stopped or has used up its restarts', async (t) => {
    const { supervisor, latest, clock, exitCode } = setup(t);
    supervisor.start();
    for (const name of ENGINES) latest(name).exit(EXIT_STARTUP_REFUSED);
    for (let i = 0; i < 10; i++) {
      assert.equal(exitCode(), undefined);
      latest(GATEWAY).exit(1);
      await clock.advance(5_000, 1_000);
    }
    assert.equal(exitCode(), EXIT_NOTHING_RUNNING);
    assert.notEqual(EXIT_NOTHING_RUNNING, 0);
  });
});

describe('container supervisor stop', () => {
  it('signals no engine until the gateway has exited, and never respawns', async (t) => {
    const { supervisor, latest, clock, events, exitCode, status } = setup(t);
    supervisor.start();
    events.length = 0;
    supervisor.stop('SIGTERM');
    supervisor.stop('SIGTERM');
    supervisor.stop('SIGINT');
    await clock.advance(30_000, 1_000);
    assert.deepEqual(events, [`SIGTERM ${GATEWAY}`]);
    latest(GATEWAY).exit(0);
    await settle();
    assert.deepEqual(events.slice(2), ENGINES.map((name) => `SIGTERM ${name}`));
    assert.equal(exitCode(), undefined);
    for (const name of ENGINES) latest(name).exit(1); // even a failing exit is final
    await clock.advance(60_000, 1_000);
    assert.equal(exitCode(), 0);
    assert.equal(events.some((event) => event.startsWith('spawn')), false);
    for (const name of [GATEWAY, ...ENGINES]) assert.equal(status(name).status, 'stopped');
  });

  it('kills a process group that outlives its kill_timeout and exits 1', async (t) => {
    const { supervisor, latest, clock, events, exitCode } = setup(t);
    supervisor.start();
    events.length = 0;
    supervisor.stop('SIGTERM');
    await clock.advance(35_000, 1_000);
    assert.deepEqual(events, [`SIGTERM ${GATEWAY}`, `SIGKILL ${GATEWAY}`], 'engines still wait for the exit');
    latest(GATEWAY).exit(null, 'SIGKILL');
    await settle();
    latest(ENGINES[0]).exit(0);
    latest(ENGINES[1]).exit(0);
    await clock.advance(24_000, 1_000);
    assert.equal(events.filter((event) => event.startsWith('SIGKILL')).length, 1);
    await clock.advance(1_000);
    assert.equal(events.at(-1), `SIGKILL ${ENGINES[2]}`);
    latest(ENGINES[2]).exit(null, 'SIGKILL');
    await settle();
    assert.equal(exitCode(), 1);
  });

  it('cancels pending restarts, including one of the gateway', async (t) => {
    const { supervisor, latest, clock, events, exitCode } = setup(t);
    supervisor.start();
    latest(GATEWAY).exit(1);
    latest(ENGINES[0]).exit(1);
    events.length = 0;
    supervisor.stop('SIGTERM');
    await settle();
    assert.deepEqual(events, [`SIGTERM ${ENGINES[1]}`, `SIGTERM ${ENGINES[2]}`]);
    latest(ENGINES[1]).exit(0);
    latest(ENGINES[2]).exit(0);
    await clock.advance(60_000, 1_000);
    assert.equal(events.some((event) => event.startsWith('spawn')), false);
    assert.equal(exitCode(), 0);
  });

  it('turns a gateway restart in progress into a stop', async (t) => {
    const { supervisor, latest, clock, events } = setup(t);
    supervisor.start();
    events.length = 0;
    latest(GATEWAY).emit('message', { type: 'restart' });
    supervisor.stop('SIGTERM');
    await clock.advance(1_000);
    assert.deepEqual(events, [`SIGTERM ${GATEWAY}`]);
    latest(GATEWAY).exit(0);
    await settle();
    assert.deepEqual(events.slice(1), [`exit ${GATEWAY}`, ...ENGINES.map((name) => `SIGTERM ${name}`)]);
  });

  it('does not restart an engine that crashes while the gateway drains', async (t) => {
    const { supervisor, latest, clock, events, exitCode } = setup(t);
    supervisor.start();
    supervisor.stop('SIGTERM');
    latest(ENGINES[0]).exit(1);
    await clock.advance(6_000, 1_000);
    latest(GATEWAY).exit(0);
    await settle();
    latest(ENGINES[1]).exit(0);
    latest(ENGINES[2]).exit(0);
    await settle();
    assert.equal(exitCode(), 0);
    assert.equal(events.filter((event) => event === `spawn ${ENGINES[0]}`).length, 1);
    assert.equal(events.includes(`SIGTERM ${ENGINES[0]}`), false);
  });

  it('waits only briefly for a leftover process that holds an output pipe open', async (t) => {
    const { supervisor, latest, clock, exitCode } = setup(t);
    supervisor.start();
    supervisor.stop('SIGTERM');
    latest(GATEWAY).emit('exit', 0, null); // its pipes stay open
    await settle();
    for (const name of ENGINES) latest(name).exit(0);
    await settle();
    await clock.advance(950);
    assert.equal(exitCode(), undefined);
    await clock.advance(50);
    assert.equal(exitCode(), 0);
  });
});

it('runs real processes: IPC restart, ordered stop and exit code', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'container-supervisor-real-'));
  fs.mkdirSync(path.join(root, 'logs'));
  // The gateway asks for one restart, then stops slowly; the engine reports when it is signalled.
  fs.writeFileSync(path.join(root, 'gateway.js'), `
    const fs = require('node:fs');
    process.on('SIGTERM', () => setTimeout(() => { console.log('gateway done'); process.exit(0); }, 100));
    setInterval(() => {}, 1000);
    if (!fs.existsSync('restarted')) { fs.writeFileSync('restarted', ''); process.send({ type: 'restart' }); }
    else console.log('gateway back');`);
  fs.writeFileSync(path.join(root, 'engine.js'), `
    process.on('SIGTERM', () => { console.log('engine signalled'); process.exit(0); });
    setInterval(() => {}, 1000);`);
  const [gateway, engine] = ecosystemApps;
  fs.writeFileSync(path.join(root, 'main.js'), `
    const { createSupervisor } = require(${JSON.stringify(require.resolve('../scripts/container-supervisor'))});
    const supervisor = createSupervisor({ statusFile: 'status.json', apps: ${JSON.stringify([
    { ...gateway, script: 'gateway.js', cwd: root }, { ...engine, script: 'engine.js', cwd: root },
  ])} });
    process.on('SIGTERM', () => supervisor.stop('SIGTERM'));
    supervisor.start();
    supervisor.done.then((code) => process.exit(code));`);
  const child = spawn(process.execPath, ['main.js'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => {
    child.kill('SIGKILL');
    // After a failure the detached apps can still run. A stopped app has no pid here.
    const statusFile = path.join(root, 'status.json');
    const { apps } = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : { apps: [] };
    for (const { pid } of apps) {
      if (pid) try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    const wasBack = output.includes('gateway back');
    output += chunk;
    if (!wasBack && output.includes('gateway back')) child.kill('SIGTERM');
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, output);
  assert.equal(output.match(/critical-mass-coinbase started/g).length, 1);
  assert.equal(output.match(/critical-mass started/g).length, 2);
  assert.match(output, /received SIGTERM[^]*critical-mass exited with code 0[^]*engine signalled/);
  assert.match(fs.readFileSync(path.join(root, 'logs', 'critical-mass-coinbase-out.log'), 'utf8'), /: engine signalled\n$/);
});
