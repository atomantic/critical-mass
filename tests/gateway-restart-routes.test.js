// @ts-check
/**
 * Route tests for issue #534 — POST /api/gateway/restart must verify that PM2,
 * or the container supervisor, manages the process before responding success.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createFakeApp, invoke } = require('./helpers/route-harness');

describe('POST /api/gateway/restart in the container image', () => {
  /** @param {import('node:test').TestContext} t @param {boolean} connected */
  const setup = (t, connected) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    /** @type {unknown[]} */
    const sent = [];
    // The test process is itself a child with an IPC channel, so replace all three.
    const fakes = { connected, send: (/** @type {unknown} */ message) => { sent.push(message); return true; } };
    for (const [key, value] of Object.entries(fakes)) {
      const original = Object.getOwnPropertyDescriptor(process, key);
      Object.defineProperty(process, key, { value, configurable: true, writable: true });
      t.after(() => {
        if (original) Object.defineProperty(process, key, original);
        else delete process[key];
      });
    }
    process.env.CRITICAL_MASS_SUPERVISOR = '1';
    t.after(() => { delete process.env.CRITICAL_MASS_SUPERVISOR; });
    const app = createFakeApp();
    require('../src/routes/gateway-routes')(app);
    return { app, sent };
  };

  it('answers 202, then asks the supervisor to restart the gateway', async (t) => {
    const { app, sent } = setup(t, true);
    const res = await invoke(app, 'POST /api/gateway/restart');
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.body, { success: true, message: 'Restarting...' });
    t.mock.timers.tick(499);
    assert.deepEqual(sent, [], 'the response gets time to leave first');
    t.mock.timers.tick(1);
    assert.deepEqual(sent, [{ type: 'restart' }]);
  });

  it('answers 503 when the supervisor is not connected', async (t) => {
    const { app, sent } = setup(t, false);
    const res = await invoke(app, 'POST /api/gateway/restart');
    assert.equal(res.statusCode, 503);
    assert.match(res.body.error, /restart the container/);
    t.mock.timers.tick(1_000);
    assert.deepEqual(sent, []);
  });
});

/** Minimal express-like app that captures route handlers. */
/** Minimal res stub capturing the JSON payload and status code. */
describe('POST /api/gateway/restart validates PM2 process (issue #534)', () => {
  it('responds 202 when PM2 pre-flight check succeeds', async () => {
    // `mock.method` proxies the original function, so the mock still exposes
    // real `exec`'s `util.promisify.custom` — `promisify(exec)` in the route
    // would call through to the host's pm2 and the assertion would only hold
    // on a machine that happens to have it installed. Assign a plain stub,
    // which has no custom symbol, so promisify wraps the stub itself.
    const childProcess = require('node:child_process');
    const realExecFile = childProcess.execFile;
    const commands = [];
    Object.defineProperty(childProcess, 'execFile', { value: (cmd, args, options, done) => {
      const callback = typeof options === 'function' ? options : done;
      commands.push([cmd, ...args].join(' '));
      callback(null, args[0] === 'describe' ? '{"name": "critical-mass"}' : 'restarted', '');
    } });

    try {
      // Clear cache and load routes with the stubbed exec
      delete require.cache[require.resolve('../src/routes/gateway-routes')];
      const registerGatewayRoutes = require('../src/routes/gateway-routes');
      const app = createFakeApp();
      registerGatewayRoutes(app);

      const res = await invoke(app, 'POST /api/gateway/restart');
      assert.equal(res.statusCode, 202);
      assert.equal(res.body.success, true);
      assert.equal(res.body.message, 'Restarting...');
      assert.ok(commands.some(cmd => cmd.includes('pm2 describe')), 'pre-flight check ran through the stub');
    } finally {
      childProcess.execFile = realExecFile;
      delete require.cache[require.resolve('../src/routes/gateway-routes')];
    }
  });

  it('answers 503 naming an unresponsive PM2 daemon when the pre-flight check times out', async () => {
    const childProcess = require('node:child_process');
    const realExecFile = childProcess.execFile;
    const seenOptions = [];
    Object.defineProperty(childProcess, 'execFile', { value: (cmd, args, options, done) => {
      seenOptions.push(options);
      done(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', '');
    } });
    try {
      delete require.cache[require.resolve('../src/routes/gateway-routes')];
      const registerGatewayRoutes = require('../src/routes/gateway-routes');
      const app = createFakeApp();
      registerGatewayRoutes(app);

      const res = await invoke(app, 'POST /api/gateway/restart');
      assert.equal(res.statusCode, 503);
      assert.match(res.body.error, /PM2 did not respond/);
      assert.ok(seenOptions[0]?.timeout > 0, 'the pre-flight exec is bounded');
    } finally {
      childProcess.execFile = realExecFile;
      delete require.cache[require.resolve('../src/routes/gateway-routes')];
    }
  });

  it('responds 503 when PM2 pre-flight check fails (even with real PM2)', async () => {
    // Don't mock - this test verifies the behavior when PM2 is actually not available
    // by using a non-existent process name
    const oldEnv = process.env.PM2_PROCESS_NAME;
    process.env.PM2_PROCESS_NAME = 'definitely-does-not-exist-' + Date.now();

    try {
      delete require.cache[require.resolve('../src/routes/gateway-routes')];
      const registerGatewayRoutes = require('../src/routes/gateway-routes');
      const app = createFakeApp();
      registerGatewayRoutes(app);

      const res = await invoke(app, 'POST /api/gateway/restart');
      // This should return 503 when PM2 doesn't manage the non-existent process
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.success, false);
      assert(res.body.error);
    } finally {
      if (oldEnv === undefined) {
        delete process.env.PM2_PROCESS_NAME;
      } else {
        process.env.PM2_PROCESS_NAME = oldEnv;
      }
    }
  });

  it('rejects an invalid PM2_PROCESS_NAME without spawning anything (issue #1586)', async () => {
    const childProcess = require('node:child_process');
    const realExecFile = childProcess.execFile;
    const oldEnv = process.env.PM2_PROCESS_NAME;
    let spawned = 0;
    Object.defineProperty(childProcess, 'execFile', { value: () => { spawned++; } });
    process.env.PM2_PROCESS_NAME = '--help';
    try {
      delete require.cache[require.resolve('../src/routes/gateway-routes')];
      const registerGatewayRoutes = require('../src/routes/gateway-routes');
      const app = createFakeApp();
      registerGatewayRoutes(app);
      const res = await invoke(app, 'POST /api/gateway/restart');
      assert.equal(res.statusCode, 500);
      assert.equal(spawned, 0);
    } finally {
      childProcess.execFile = realExecFile;
      if (oldEnv === undefined) delete process.env.PM2_PROCESS_NAME; else process.env.PM2_PROCESS_NAME = oldEnv;
      delete require.cache[require.resolve('../src/routes/gateway-routes')];
    }
  });
});
