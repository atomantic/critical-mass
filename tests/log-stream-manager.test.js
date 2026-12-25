const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  MAX_BATCH_LINES,
  createLogStreamRegistry,
  registerLogStreamHandlers,
  disconnectLogStream,
} = require('../src/gateway/log-stream-manager');

/**
 * Minimal stand-in for a child_process ChildProcess: an EventEmitter with
 * stdout/stderr sub-emitters and a `kill()` that just marks itself killed
 * (tests fire 'close'/'error' explicitly to control ordering/races).
 */
const createFakeChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
};

/** Minimal stand-in for a realtime bus socket: records emitted events. */
const createFakeSocket = (id) => {
  const socket = new EventEmitter();
  socket.id = id;
  socket.emitted = [];
  const realEmit = socket.emit.bind(socket);
  socket.emit = (event, payload) => {
    socket.emitted.push({ event, payload });
    return true;
  };
  socket.trigger = (event, payload) => realEmit(event, payload);
  return socket;
};

const noopLog = () => {};

const ALLOWED = new Set(['critical-mass']);

describe('log-stream-manager registry', () => {
  it('end() tears down and returns the entry when the child is still current', () => {
    const registry = createLogStreamRegistry();
    const child = createFakeChild();
    registry.start('s1', 'critical-mass', child);

    const result = registry.end('s1', child);

    assert.equal(result.processName, 'critical-mass');
    assert.equal(registry.get('s1'), undefined);
  });

  it('dedupes an error immediately followed by close on the same child into one terminal', () => {
    const registry = createLogStreamRegistry();
    const child = createFakeChild();
    registry.start('s1', 'critical-mass', child);

    const first = registry.end('s1', child); // simulates the 'error' handler
    const second = registry.end('s1', child); // simulates the subsequent 'close'

    assert.ok(first, 'first end() call should return the entry');
    assert.equal(second, null, 'second end() call must be a no-op');
  });

  it('stop() (deliberate unsubscribe) prevents a later delayed end() from firing', () => {
    const registry = createLogStreamRegistry();
    const child = createFakeChild();
    registry.start('s1', 'critical-mass', child);

    const stopped = registry.stop('s1');
    const delayedClose = registry.end('s1', child);

    assert.ok(stopped);
    assert.equal(child.killed, true);
    assert.equal(delayedClose, null, 'unsubscribed child close must not clear/notify');
  });

  it('an old child\'s delayed close cannot clobber a replacement subscription', () => {
    const registry = createLogStreamRegistry();
    const oldChild = createFakeChild();
    const newChild = createFakeChild();

    registry.start('s1', 'critical-mass', oldChild);
    registry.start('s1', 'critical-mass', newChild); // replacement kills oldChild internally

    assert.equal(oldChild.killed, true);

    const delayedClose = registry.end('s1', oldChild);
    assert.equal(delayedClose, null, 'stale child must not remove the replacement entry');
    assert.equal(registry.get('s1').process, newChild, 'replacement entry must still be active');

    const currentClose = registry.end('s1', newChild);
    assert.equal(currentClose.processName, 'critical-mass');
  });

  it('disconnect (stop) blocks a subsequent delayed close from the same child', () => {
    const registry = createLogStreamRegistry();
    const child = createFakeChild();
    registry.start('s1', 'critical-mass', child);

    disconnectLogStream({ socket: { id: 's1' }, registry, log: noopLog });
    const delayedClose = registry.end('s1', child);

    assert.equal(delayedClose, null);
    assert.equal(registry.get('s1'), undefined);
  });
});

describe('log-stream-manager socket handlers', () => {
  const setup = () => {
    const registry = createLogStreamRegistry();
    const socket = createFakeSocket('s1');
    let spawned = [];
    const spawnFn = () => {
      const child = createFakeChild();
      spawned.push(child);
      return child;
    };
    registerLogStreamHandlers({ socket, registry, spawnFn, log: noopLog, allowedProcesses: ALLOWED });
    return { registry, socket, spawned };
  };

  it('a clean exit (code 0) emits logs:terminal with reason exited and clears Streaming', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    child.emit('close', 0, null);

    const terminal = socket.emitted.find(e => e.event === 'logs:terminal');
    assert.ok(terminal, 'expected a logs:terminal event');
    assert.equal(terminal.payload.reason, 'exited');
    assert.equal(terminal.payload.processName, 'critical-mass');
  });

  it('a crash (nonzero code or signal) emits logs:terminal with reason crashed', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    child.emit('close', 1, null);

    const terminal = socket.emitted.find(e => e.event === 'logs:terminal');
    assert.ok(terminal);
    assert.equal(terminal.payload.reason, 'crashed');
    assert.equal(terminal.payload.code, 1);
  });

  it('a spawn error followed by close yields exactly one logs:terminal', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    child.emit('error', new Error('ENOENT'));
    child.emit('close', null, null);

    const terminals = socket.emitted.filter(e => e.event === 'logs:terminal');
    assert.equal(terminals.length, 1, 'expected exactly one terminal notification');
    assert.equal(terminals[0].payload.reason, 'error');
    assert.equal(terminals[0].payload.message, 'ENOENT');
  });

  it('explicit unsubscribe emits logs:unsubscribed, not a spurious logs:terminal', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    socket.trigger('logs:unsubscribe');
    child.emit('close', 0, null); // delayed close arrives after unsubscribe

    const terminals = socket.emitted.filter(e => e.event === 'logs:terminal');
    const unsubscribed = socket.emitted.filter(e => e.event === 'logs:unsubscribed');
    assert.equal(terminals.length, 0, 'unsubscribe must not produce a terminal notification');
    assert.equal(unsubscribed.length, 1);
  });

  it('resubscribing to a new tail size replaces the stream without the old child clearing it', () => {
    const { socket, spawned, registry } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const firstChild = spawned[0];

    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 500 });
    const secondChild = spawned[1];

    assert.equal(firstChild.killed, true);
    assert.equal(registry.get('s1').process, secondChild);

    firstChild.emit('close', 0, null); // stale close from the replaced child

    const terminals = socket.emitted.filter(e => e.event === 'logs:terminal');
    assert.equal(terminals.length, 0, 'replaced child close must not notify');
    assert.equal(registry.get('s1').process, secondChild, 'replacement must remain active');
  });

  it('invalid process name is rejected without spawning', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'not-allowed', lines: 100 });

    assert.equal(spawned.length, 0);
    const err = socket.emitted.find(e => e.event === 'logs:error');
    assert.ok(err);
  });

  it('strips ANSI colour codes from stdout/stderr before emit (#588)', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    child.stdout.emit('data', Buffer.from('\u001B[31m\u001B[1m>>>> do: pm2 update\u001B[22m\u001B[39m\n'));
    child.stderr.emit('data', Buffer.from('\u001B[1m\u001B[90m[TAILING] last 500 lines\u001B[39m\u001B[22m\n'));
    child.stdout.emit('data', Buffer.from('🚀 plain engine line\n'));

    assert.equal(socket.emitted.filter(e => e.event === 'logs:line').length, 0);
    const batches = socket.emitted.filter(e => e.event === 'logs:batch');
    assert.equal(batches.length, 3);
    assert.deepEqual(batches[0].payload.lines, ['>>>> do: pm2 update']);
    assert.equal(batches[0].payload.type, 'stdout');
    assert.equal(batches[0].payload.processName, 'critical-mass');
    assert.equal(typeof batches[0].payload.timestamp, 'number');
    assert.deepEqual(batches[1].payload.lines, ['[TAILING] last 500 lines']);
    assert.equal(batches[1].payload.type, 'stderr');
    assert.deepEqual(batches[2].payload.lines, ['🚀 plain engine line']);
    for (const { payload } of batches) {
      for (const line of payload.lines) {
        assert.equal(line.includes('\u001B'), false);
      }
    }
  });

  it('drops lines that are only ANSI escape codes or whitespace (#588)', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    child.stdout.emit('data', Buffer.from('\u001B[31m\u001B[1m\u001B[22m\u001B[39m\n   \n\t\n'));
    child.stderr.emit('data', Buffer.from('\u001B[0m\n  \n'));
    child.stdout.emit('data', Buffer.from('kept\n'));

    assert.equal(socket.emitted.filter(e => e.event === 'logs:line').length, 0);
    const batches = socket.emitted.filter(e => e.event === 'logs:batch');
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0].payload.lines, ['kept']);
  });

  it('batches multi-line stdout/stderr chunks into logs:batch instead of per-line logs:line', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    child.stdout.emit('data', Buffer.from('first\n\u001B[32msecond\u001B[39m\n   \nthird\n'));
    child.stderr.emit('data', Buffer.from('err-1\nerr-2\n'));

    assert.equal(socket.emitted.filter(e => e.event === 'logs:line').length, 0, 'multi-line chunks must not emit per-line logs:line');
    const batches = socket.emitted.filter(e => e.event === 'logs:batch');
    assert.equal(batches.length, 2);
    assert.equal(batches[0].payload.type, 'stdout');
    assert.deepEqual(batches[0].payload.lines, ['first', 'second', 'third']);
    assert.equal(batches[1].payload.type, 'stderr');
    assert.deepEqual(batches[1].payload.lines, ['err-1', 'err-2']);
  });

  it('caps each logs:batch slice at MAX_BATCH_LINES while preserving line order', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 2000 });
    const child = spawned[0];

    const total = MAX_BATCH_LINES * 2 + 37;
    const expected = Array.from({ length: total }, (_, i) => `line-${i}`);
    child.stdout.emit('data', Buffer.from(`${expected.join('\n')}\n`));

    assert.equal(socket.emitted.filter(e => e.event === 'logs:line').length, 0);
    const batches = socket.emitted.filter(e => e.event === 'logs:batch');
    assert.equal(batches.length, 3);
    assert.deepEqual(batches.map(b => b.payload.lines.length), [MAX_BATCH_LINES, MAX_BATCH_LINES, 37]);
    assert.deepEqual(batches.flatMap(b => b.payload.lines), expected);
  });

  it('reassembles partial lines split across consecutive data chunks', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:subscribe', { processName: 'critical-mass', lines: 100 });
    const child = spawned[0];

    child.stdout.emit('data', Buffer.from('hello '));
    assert.equal(socket.emitted.filter(e => e.event === 'logs:batch').length, 0);

    child.stdout.emit('data', Buffer.from('world\nsecond\npar'));
    child.stdout.emit('data', Buffer.from('tial\n'));

    const batches = socket.emitted.filter(e => e.event === 'logs:batch');
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[0].payload.lines, ['hello world', 'second']);
    assert.deepEqual(batches[1].payload.lines, ['partial']);
  });
});

describe('log-stream-manager flush handler (#451)', () => {
  const setup = () => {
    const registry = createLogStreamRegistry();
    const socket = createFakeSocket('s1');
    let spawned = [];
    const spawnFn = () => {
      const child = createFakeChild();
      spawned.push(child);
      return child;
    };
    registerLogStreamHandlers({ socket, registry, spawnFn, log: noopLog, allowedProcesses: ALLOWED });
    return { registry, socket, spawned };
  };

  it('exit code 0 emits a single success result', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    spawned[0].emit('close', 0);

    const flushed = socket.emitted.filter(e => e.event === 'logs:flushed');
    assert.equal(flushed.length, 1);
    assert.deepEqual(flushed[0].payload, { processName: 'critical-mass', success: true });
  });

  it('a nonzero exit emits a failure result with a safe reason, no raw output', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    spawned[0].emit('close', 1);

    const flushed = socket.emitted.filter(e => e.event === 'logs:flushed');
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].payload.success, false);
    assert.equal(flushed[0].payload.reason, 'exit code 1');
  });

  it('a spawn error emits a failure result', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    spawned[0].emit('error', new Error('ENOENT'));

    const flushed = socket.emitted.filter(e => e.event === 'logs:flushed');
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].payload.success, false);
    assert.match(flushed[0].payload.reason, /spawn failed/);
  });

  it('a spawn error followed by close yields exactly one result, not two', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    spawned[0].emit('error', new Error('ENOENT'));
    spawned[0].emit('close', null);

    const flushed = socket.emitted.filter(e => e.event === 'logs:flushed');
    assert.equal(flushed.length, 1, 'expected exactly one logs:flushed result');
  });

  it('invalid process name is rejected without spawning a flush', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'not-allowed' });

    assert.equal(spawned.length, 0);
    const err = socket.emitted.find(e => e.event === 'logs:error');
    assert.ok(err);
  });

  const results = (socket) => socket.emitted.filter(e => e.event === 'logs:flushed').map(e => e.payload);

  it('shares one child between concurrent flushes, one result per socket', () => {
    const { registry, socket, spawned } = setup();
    const other = createFakeSocket('s2');
    registerLogStreamHandlers({
      socket: other, registry, log: noopLog, allowedProcesses: ALLOWED,
      spawnFn: () => assert.fail('a second child was spawned'),
    });
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    other.trigger('logs:flush', { processName: 'critical-mass' });
    spawned[0].emit('close', 0);

    assert.equal(spawned.length, 1);
    assert.equal(results(socket).length, 1);
    assert.equal(results(other).length, 1);
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    assert.equal(spawned.length, 2, 'a settled flush does not block the next');
  });

  it('kills a wedged child after 10s and reports the timeout once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    t.mock.timers.tick(9_999);
    assert.equal(spawned[0].killed, false);
    t.mock.timers.tick(1);
    const timedOut = { processName: 'critical-mass', success: false, reason: 'timed out after 10s' };
    assert.equal(spawned[0].killed, true);
    assert.deepEqual(results(socket), [timedOut]);

    socket.trigger('logs:flush', { processName: 'critical-mass' });
    assert.equal(spawned.length, 1, 'no second child while the killed one is alive');
    assert.deepEqual(results(socket), [timedOut, timedOut]);

    spawned[0].emit('error', new Error('kill EPERM'));
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    assert.equal(spawned.length, 1, 'a failed kill does not release the child');

    spawned[0].emit('exit', null, 'SIGKILL');
    spawned[0].emit('close', null);
    assert.equal(results(socket).length, 3, 'the late exit reports nothing');
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    assert.equal(spawned.length, 2);
  });

  it('settles on exit while a descendant still holds the stdio pipes', () => {
    const { socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    spawned[0].emit('exit', 0);

    assert.deepEqual(results(socket), [{ processName: 'critical-mass', success: true }]);
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    assert.equal(spawned.length, 2);
  });

  it('stopAll() kills an active flush child and drops its result', () => {
    const { registry, socket, spawned } = setup();
    socket.trigger('logs:flush', { processName: 'critical-mass' });
    registry.stopAll();
    spawned[0].emit('close', null);

    assert.equal(spawned[0].killed, true);
    assert.deepEqual(results(socket), []);
  });
});


describe('log-stream-manager untrusted payloads', () => {
  const invalidPayloads = [
    null, undefined, [], 'critical-mass', 1, true,
    {}, { processName: null }, { processName: 1 },
    { processName: { toString: 7 } },
  ];
  for (const event of ['logs:subscribe', 'logs:flush']) {
    for (const payload of invalidPayloads) {
      it(`${event} rejects ${JSON.stringify(payload)} without throwing or spawning`, () => {
        const socket = createFakeSocket('s1');
        let spawns = 0;
        registerLogStreamHandlers({
          socket, registry: createLogStreamRegistry(),
          spawnFn: () => { spawns++; return createFakeChild(); },
          log: noopLog, allowedProcesses: ALLOWED,
        });
        assert.doesNotThrow(() => socket.trigger(event, payload));
        assert.equal(spawns, 0);
        assert.equal(socket.emitted.length, 1);
        assert.equal(socket.emitted[0].event, 'logs:error');
        assert.equal(typeof socket.emitted[0].payload.error, 'string');
      });
    }
  }

  for (const lines of [null, {}, { toString: 7 }, [], true]) {
    it(`rejects invalid lines ${JSON.stringify(lines)} and preserves an existing stream`, () => {
      const socket = createFakeSocket('s1');
      const registry = createLogStreamRegistry();
      const child = createFakeChild();
      registry.start(socket.id, 'critical-mass', child);
      let spawns = 0;
      registerLogStreamHandlers({
        socket, registry, spawnFn: () => { spawns++; return createFakeChild(); },
        log: noopLog, allowedProcesses: ALLOWED,
      });
      assert.doesNotThrow(() => socket.trigger('logs:subscribe', { processName: 'critical-mass', lines }));
      assert.equal(spawns, 0);
      assert.equal(registry.get(socket.id).process, child);
      assert.equal(child.killed, false);
      assert.equal(socket.emitted[0].event, 'logs:error');
    });
  }

  it('preserves default, numeric and string line counts with clamping', () => {
    const socket = createFakeSocket('s1');
    const calls = [];
    registerLogStreamHandlers({
      socket, registry: createLogStreamRegistry(),
      spawnFn: (...args) => { calls.push(args); return createFakeChild(); },
      log: noopLog, allowedProcesses: ALLOWED,
    });
    for (const lines of [undefined, 100, '250', -1, 99999]) {
      socket.trigger('logs:subscribe', { processName: 'critical-mass', lines });
    }
    assert.deepEqual(calls.map((call) => call[1].at(-1)), ['500', '100', '250', '1', '5000']);
  });
});

describe('createLogStreamRegistry stopAll', () => {
  it('kills every child and empties the registry', () => {
    const registry = createLogStreamRegistry();
    const a = createFakeChild();
    const b = createFakeChild();
    registry.start('s1', 'p1', a);
    registry.start('s2', 'p2', b);
    registry.stopAll();
    assert.equal(a.killed, true);
    assert.equal(b.killed, true);
    assert.equal(registry.get('s1'), undefined);
    assert.equal([...registry.entries()].length, 0);
  });

  it('lets the real registry run through createGatewayShutdown to a clean exit', async () => {
    const { createGatewayShutdown } = require('../src/gateway/gateway-shutdown');
    const registry = createLogStreamRegistry();
    const child = createFakeChild();
    registry.start('s1', 'p1', child);
    const calls = [];
    const gateway = createGatewayShutdown({
      cancelSchedules: () => calls.push('cancel'),
      stopProducers: () => { calls.push('producers'); registry.stopAll(); },
      stopNotifier: () => calls.push('notifier'),
      disconnectIPC: () => calls.push('disconnect'),
      closeListeners: () => calls.push('listeners'),
      log: () => {},
      exit: (code) => calls.push(`exit:${code}`),
    });
    await gateway.shutdown('SIGTERM');
    assert.equal(child.killed, true);
    assert.deepEqual(calls, ['cancel', 'producers', 'producers', 'disconnect', 'notifier', 'listeners', 'exit:0']);
  });
});
