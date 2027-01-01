const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { apps, PORTS } = require('../ecosystem.config.cjs');
const exchanges = require('../src/config/exchanges');
const { SHUTDOWN_TIMEOUT_MS } = require('../src/gateway/gateway-shutdown');
const { FILL_DRAIN_MS } = require('../src/engine/engine-locks');
const {
  DEFAULT_IPC_DRAIN_TIMEOUT_MS, DEFAULT_PROCESS_DRAIN_TIMEOUT_MS,
  DEFAULT_START_JOIN_TIMEOUT_MS, DEFAULT_SHUTDOWN_WATCHDOG_MS,
} = require('../src/engine/engine-shutdown');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const { SHUTDOWN_WATCHDOG_MS: watchdogMs } = require('../src/engine/engine-main');
const compose = read('docker-compose.yml');
const graceOf = (file) => {
  const m = /^\s*stop_grace_period:\s*(\d+)(s|m)\s*(?:#.*)?$/m.exec(read(file));
  assert.ok(m, `${file} must set stop_grace_period`);
  return Number(m[1]) * (m[2] === 'm' ? 60000 : 1000);
};
// The shortest grace any shipped Compose file allows.
const graceMs = Math.min(...['docker-compose.yml', 'umbrel/docker-compose.yml'].map(graceOf));
const deadlineFor = (app) => (app.name === 'critical-mass' ? SHUTDOWN_TIMEOUT_MS : watchdogMs);

describe('PM2 kill_timeout ordering', () => {
  it('engine watchdog outlasts the in-flight fill drain', () => {
    assert.ok(watchdogMs > FILL_DRAIN_MS);
  });

  it('engine shutdown budget (bounded steps + shared stop() drain) fits inside the watchdog', () => {
    // IPC drain + fund-start join + market-start join, then stop()'s single
    // flash-cancel/fill-drain budget, then the process-wide write drain.
    const worstCaseMs = DEFAULT_IPC_DRAIN_TIMEOUT_MS + 2 * DEFAULT_START_JOIN_TIMEOUT_MS
      + FILL_DRAIN_MS + DEFAULT_PROCESS_DRAIN_TIMEOUT_MS;
    assert.ok(worstCaseMs < watchdogMs, `${worstCaseMs}ms of bounded steps must fit in the ${watchdogMs}ms watchdog`);
    assert.equal(DEFAULT_SHUTDOWN_WATCHDOG_MS, watchdogMs, 'coordinator default and engine literal agree');
  });

  const longRunning = apps.filter((a) => a.name !== 'critical-mass-ui');

  it('covers the gateway and every engine', () => {
    assert.deepEqual(longRunning.map(app => app.name), ['critical-mass', ...exchanges.map(({ pm2Name }) => pm2Name)]);
  });

  it('docker stop_grace_period covers the ordered gateway-then-engine stop', () => {
    const gateway = apps.find((a) => a.name === 'critical-mass');
    const engineKill = Math.max(...longRunning.filter((a) => a !== gateway).map((a) => a.kill_timeout));
    assert.ok(graceMs > gateway.kill_timeout + engineKill);
  });

  it('the image runs the container supervisor, which orders the stop, and has no PM2', () => {
    const dockerfile = read('Dockerfile');
    const entrypoint = read('docker-entrypoint.sh');
    // `exec`: a shell left in between would not pass SIGTERM on.
    assert.match(entrypoint, /^exec env CRITICAL_MASS_DEV_UI=0 node \/app\/scripts\/container-supervisor\.js$/m);
    assert.match(dockerfile, /^ENTRYPOINT \["\/sbin\/tini", "--", "\/docker-entrypoint\.sh"\]$/m);
    assert.match(dockerfile, /^COPY --chown=1000:1000 scripts\/container-supervisor\.js /m);
    assert.match(read('.dockerignore'), /^!scripts\/container-supervisor\.js$/m);
    for (const text of [dockerfile, entrypoint, read('.dockerignore')]) assert.doesNotMatch(text, /pm2/i);
  });

  for (const app of longRunning) {
    it(`${app.name}: kill_timeout > in-process deadline and < docker stop_grace_period`, () => {
      assert.ok(Number.isFinite(app.kill_timeout), 'kill_timeout must be set');
      assert.ok(app.kill_timeout > deadlineFor(app));
      assert.ok(graceMs > app.kill_timeout);
    });
  }
});

describe('Docker container health', () => {
  it('checks the gateway session endpoint on loopback with a bounded request', () => {
    const healthcheck = read('Dockerfile').match(
      /^HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \\\r?\n +CMD (\[.+\])$/m,
    );
    assert.ok(healthcheck, 'Dockerfile must define the gateway health check');
    const [command, flag, script] = JSON.parse(healthcheck[1]);
    assert.equal(command, 'node');
    assert.equal(flag, '-e');
    // The gateway always listens on PORTS.API in the container, whatever PORT the operator sets.
    assert.ok(script.includes(`fetch('http://127.0.0.1:${PORTS.API}/api/auth/session'`));
    assert.equal(script.includes('process.env.PORT'), false);
    assert.match(script, /signal: AbortSignal\.timeout\(3000\)/);
  });
});

describe('Docker Compose container logs', () => {
  it('rotates the critical-mass service JSON logs at 10 MiB and keeps five files', () => {
    const service = /^  critical-mass:\r?\n(?:^(?:    .*)?\r?\n)*/m.exec(compose);
    assert.ok(service, 'critical-mass service must be configured');
    assert.match(
      service[0],
      /^    logging:\r?\n      driver: json-file\r?\n      options:\r?\n        max-size: "10m"\r?\n        max-file: "5"\r?$/m,
    );
  });
});
