const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { apps } = require('../ecosystem.config.cjs');
const {
  MAX_BATCH_LINES,
  getLogFilesByProcess,
  createLogStreamRegistry,
  registerLogStreamHandlers,
  disconnectLogStream,
} = require('../src/gateway/log-stream-manager');

const NAME = 'critical-mass';
const POLL_MS = 250;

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
  socket.payloads = (event) => socket.emitted.filter((entry) => entry.event === event).map((entry) => entry.payload);
  socket.lines = (type) => socket.payloads('logs:batch').filter((batch) => !type || batch.type === type).flatMap((batch) => batch.lines);
  return socket;
};

/** Real log files with a virtual poll timer. The files do not exist until a test writes them. */
const setup = (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'log-stream-'));
  const files = { outFile: path.join(root, 'out.log'), errorFile: path.join(root, 'error.log') };
  const registry = createLogStreamRegistry();
  t.after(() => {
    registry.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const connect = (id) => {
    const socket = createFakeSocket(id);
    registerLogStreamHandlers({ socket, registry, log: () => {}, logFilesByProcess: new Map([[NAME, files]]) });
    return socket;
  };
  /** Let polls run until `ready` holds. */
  const until = async (ready) => {
    const deadline = performance.now() + 5_000;
    while (!ready()) {
      assert.ok(performance.now() < deadline, 'timed out waiting for the log stream');
      t.mock.timers.tick(POLL_MS);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  // Each tail sets one timer at the end of every completed poll.
  const timers = t.mock.method(globalThis, 'setTimeout').mock;
  /** Let polls complete, for assertions that nothing arrives. A stopped tail no longer polls. */
  const morePolls = async () => {
    const streams = [...registry.entries()].length;
    const target = timers.callCount() + 3 * streams;
    const end = performance.now() + 30;
    await until(() => (streams > 0 ? timers.callCount() >= target : performance.now() > end));
  };
  return { ...files, registry, connect, socket: connect('s1'), until, morePolls };
};

it('reads the files the process supervisor writes for each production app', () => {
  const files = getLogFilesByProcess(apps);
  assert.deepEqual([...files.keys()], [NAME, 'critical-mass-coinbase', 'critical-mass-gemini', 'critical-mass-cryptocom']);
  const logs = path.resolve(__dirname, '..', 'logs');
  assert.deepEqual(files.get('critical-mass-gemini'), {
    outFile: path.join(logs, 'critical-mass-gemini-out.log'), errorFile: path.join(logs, 'critical-mass-gemini-error.log'),
  });
  assert.equal(getLogFilesByProcess([{ name: 'critical-mass-ui', cwd: '/app' }]).size, 0);
});

describe('log stream subscription', () => {
  it('replays the last lines of each file, then follows both', async (t) => {
    const { socket, outFile, errorFile, until } = setup(t);
    fs.writeFileSync(outFile, 'one\ntwo\nthree\n');
    fs.writeFileSync(errorFile, 'bad one\nbad two\n');
    socket.trigger('logs:subscribe', { processName: NAME, lines: 2 });
    assert.deepEqual(socket.payloads('logs:subscribed'), [{ processName: NAME }]);
    await until(() => socket.lines().length === 4);
    fs.appendFileSync(outFile, 'four\n');
    fs.appendFileSync(errorFile, 'bad three\n');
    await until(() => socket.lines().length === 6);
    assert.deepEqual(socket.lines('stdout'), ['two', 'three', 'four']);
    assert.deepEqual(socket.lines('stderr'), ['bad one', 'bad two', 'bad three']);
    const [batch] = socket.payloads('logs:batch');
    assert.equal(batch.processName, NAME);
    assert.equal(typeof batch.timestamp, 'number');
  });

  it('replays the file written last at the end', async (t) => {
    const { connect, outFile, errorFile, until } = setup(t);
    fs.writeFileSync(outFile, 'out\n');
    fs.writeFileSync(errorFile, 'error\n');
    for (const [older, newer, expected] of [[outFile, errorFile, ['out', 'error']], [errorFile, outFile, ['error', 'out']]]) {
      fs.utimesSync(older, 1_000, 1_000);
      fs.utimesSync(newer, 2_000, 2_000);
      const socket = connect(expected.join());
      socket.trigger('logs:subscribe', { processName: NAME });
      await until(() => socket.lines().length === 2);
      assert.deepEqual(socket.lines(), expected);
    }
  });

  it('finds the replay start across read chunks and multi-byte characters', async (t) => {
    const { socket, outFile, until } = setup(t);
    const written = Array.from({ length: 3_000 }, (_, i) => `line ${i} €🚀 ${'é'.repeat(i % 90)}`);
    fs.writeFileSync(outFile, `${written.join('\n')}\n`);
    assert.ok(fs.statSync(outFile).size > 3 * 64 * 1024);
    socket.trigger('logs:subscribe', { processName: NAME, lines: 2_500 });
    await until(() => socket.lines().length >= 2_500);
    assert.deepEqual(socket.lines(), written.slice(-2_500));
  });

  it('defaults to 500 lines and clamps the requested count to 1..5000', async (t) => {
    const { connect, outFile, until, morePolls } = setup(t);
    fs.writeFileSync(outFile, Array.from({ length: 6_000 }, (_, i) => `${i}\n`).join(''));
    for (const [lines, expected] of [[undefined, 500], [100, 100], ['250', 250], [-1, 1], [99_999, 5_000]]) {
      const socket = connect(`s-${lines}`);
      socket.trigger('logs:subscribe', { processName: NAME, lines });
      await until(() => socket.lines().length >= expected);
      await morePolls();
      assert.equal(socket.lines().length, expected, String(lines));
      socket.trigger('logs:unsubscribe');
    }
  });

  it('caps each logs:batch slice at MAX_BATCH_LINES while preserving line order', async (t) => {
    const { socket, outFile, until } = setup(t);
    const expected = Array.from({ length: MAX_BATCH_LINES * 2 + 37 }, (_, i) => `line-${i}`);
    fs.writeFileSync(outFile, `${expected.join('\n')}\n`);
    socket.trigger('logs:subscribe', { processName: NAME, lines: 2_000 });
    await until(() => socket.lines().length === expected.length);
    assert.deepEqual(socket.payloads('logs:batch').map((batch) => batch.lines.length), [MAX_BATCH_LINES, MAX_BATCH_LINES, 37]);
    assert.deepEqual(socket.lines(), expected);
  });

  it('strips ANSI colour codes and drops lines that are blank without them (#588)', async (t) => {
    const { socket, outFile, until } = setup(t);
    fs.writeFileSync(outFile, '\u001B[31m\u001B[1mred\u001B[22m\u001B[39m\n\u001B[0m\n   \n\t\n🚀 plain engine line\n');
    socket.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.lines().length > 0);
    assert.deepEqual(socket.lines(), ['red', '🚀 plain engine line']);
  });

  it('joins a line and a character written in pieces', async (t) => {
    const { socket, outFile, until, morePolls } = setup(t);
    const text = Buffer.from('first\nprice 5 € now\n');
    const cut = text.indexOf(0xe2) + 1; // inside the euro sign
    fs.writeFileSync(outFile, text.subarray(0, cut));
    socket.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.lines().length === 1);
    await morePolls();
    fs.appendFileSync(outFile, text.subarray(cut));
    await until(() => socket.lines().length === 2);
    assert.deepEqual(socket.lines(), ['first', 'price 5 € now']);
  });

  it('delivers a very long unfinished line in pieces', async (t) => {
    const { socket, outFile, until } = setup(t);
    fs.writeFileSync(outFile, 'x'.repeat(200_000));
    socket.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.lines().length === 1);
    fs.appendFileSync(outFile, '\n');
    await until(() => socket.lines().length === 2);
    assert.equal(socket.lines().join('').length, 200_000);
  });

  it('waits for a file that does not exist yet', async (t) => {
    const { socket, errorFile, until, morePolls } = setup(t);
    socket.trigger('logs:subscribe', { processName: NAME });
    await morePolls();
    assert.deepEqual(socket.payloads('logs:terminal'), []);
    fs.writeFileSync(errorFile, 'first error\n');
    await until(() => socket.lines().length === 1);
    assert.deepEqual(socket.lines('stderr'), ['first error']);
  });

  it('continues after the log is truncated by a rotation, or replaced', async (t) => {
    const { socket, outFile, until, morePolls } = setup(t);
    fs.writeFileSync(outFile, 'before rotation\nunfinished');
    socket.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.lines().length === 1);
    fs.truncateSync(outFile, 0);
    await morePolls();
    fs.appendFileSync(outFile, 'after\n');
    await until(() => socket.lines().length === 2);

    fs.writeFileSync(`${outFile}.new`, 'a replacement longer than the old file\n');
    fs.renameSync(`${outFile}.new`, outFile);
    await until(() => socket.lines().length === 3);
    assert.deepEqual(socket.lines(), ['before rotation', 'after', 'a replacement longer than the old file']);
  });

  it('starts over when the log is truncated during a read, even if it is as long again by the next poll', async (t) => {
    const { socket, outFile, until } = setup(t);
    fs.writeFileSync(outFile, 'before\npart');
    socket.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.lines().length === 1);
    const { open } = fs.promises;
    let truncated = false;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file !== outFile || truncated) return handle;
      return {
        stat: () => handle.stat(),
        read: async (...readArgs) => {
          fs.truncateSync(outFile, 0);
          truncated = true;
          const result = await handle.read(...readArgs);
          fs.appendFileSync(outFile, 'after\nmore\nlast\n'); // longer than the old offset
          return result;
        },
        close: () => handle.close(),
      };
    });
    fs.appendFileSync(outFile, 'ial\n');
    await until(() => socket.lines().length >= 3);
    assert.deepEqual(socket.lines(), ['before', 'after', 'more', 'last']);
  });

  it('reports an unreadable log once and ends the stream', async (t) => {
    const { socket, registry, outFile, errorFile, until, morePolls } = setup(t);
    fs.mkdirSync(outFile); // reading a directory fails
    fs.writeFileSync(path.join(outFile, 'entry'), '');
    socket.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.payloads('logs:terminal').length > 0);
    fs.writeFileSync(errorFile, 'late\n');
    await morePolls();
    assert.deepEqual(socket.payloads('logs:terminal'), [
      { processName: NAME, reason: 'error', message: 'cannot read the log files (EISDIR)' },
    ]);
    assert.equal(registry.get('s1'), undefined);
    assert.deepEqual(socket.lines(), []);
  });

  for (const [label, end] of [
    ['unsubscribe', ({ socket }) => socket.trigger('logs:unsubscribe')],
    ['disconnect', ({ socket, registry }) => disconnectLogStream({ socket, registry, log: () => {} })],
    ['stopAll()', ({ registry }) => registry.stopAll()],
  ]) {
    it(`sends nothing more after ${label}`, async (t) => {
      const context = setup(t);
      const { socket, registry, outFile, until, morePolls } = context;
      fs.writeFileSync(outFile, 'seen\n');
      socket.trigger('logs:subscribe', { processName: NAME });
      await until(() => socket.lines().length === 1);
      end(context);
      assert.deepEqual([...registry.entries()], []);
      fs.appendFileSync(outFile, 'not seen\n');
      await morePolls();
      assert.deepEqual(socket.lines(), ['seen']);
      assert.deepEqual(socket.payloads('logs:terminal'), []);
      assert.equal(socket.payloads('logs:unsubscribed').length, label === 'unsubscribe' ? 1 : 0);
    });
  }

  for (const [label, content] of [['the replay search', 'x'.repeat(300_000)], ['a delivery', 'line\n'.repeat(60_000)]]) {
    it(`ends ${label} at once when the viewer leaves during a read`, async (t) => {
      const { socket, outFile, until } = setup(t);
      fs.writeFileSync(outFile, content);
      /** @type {PromiseWithResolvers<void>} */
      const { promise: gate, resolve: release } = Promise.withResolvers();
      const heldRead = label === 'a delivery' ? 2 : 1; // 5 lines are found in the first read
      let reads = 0;
      let closed = false;
      const { open } = fs.promises;
      t.mock.method(fs.promises, 'open', async (...args) => {
        const handle = await open(...args);
        return {
          stat: () => handle.stat(),
          read: async (...readArgs) => {
            reads += 1;
            if (reads === heldRead) await gate;
            return handle.read(...readArgs);
          },
          close: async () => { await handle.close(); closed = true; },
        };
      });
      socket.trigger('logs:subscribe', { processName: NAME, lines: 5 });
      await until(() => reads === heldRead);
      socket.trigger('logs:unsubscribe');
      release();
      await until(() => closed);
      assert.equal(reads, heldRead);
      assert.deepEqual(socket.lines(), []);
    });
  }

  it('replaces the stream of a socket that subscribes again', async (t) => {
    const { socket, registry, outFile, until, morePolls } = setup(t);
    fs.writeFileSync(outFile, 'old\n');
    socket.trigger('logs:subscribe', { processName: NAME });
    socket.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.lines().length > 0);
    fs.appendFileSync(outFile, 'new\n');
    await until(() => socket.lines().includes('new'));
    await morePolls();
    assert.deepEqual(socket.lines(), ['old', 'new'], 'the first stream sends nothing');
    assert.equal([...registry.entries()].length, 1);
  });

  it('echoes subscriptionId on subscribed, batch, terminal, and unsubscribed events', async (t) => {
    const { socket, connect, outFile, until } = setup(t);
    fs.writeFileSync(outFile, 'hello\n');
    socket.trigger('logs:subscribe', { processName: NAME, lines: 10, subscriptionId: 7 });
    assert.deepEqual(socket.payloads('logs:subscribed'), [{ processName: NAME, subscriptionId: 7 }]);
    await until(() => socket.lines().length === 1);
    const [batch] = socket.payloads('logs:batch');
    assert.equal(batch.processName, NAME);
    assert.equal(batch.subscriptionId, 7);

    socket.trigger('logs:unsubscribe', { processName: NAME, subscriptionId: 7 });
    assert.deepEqual(socket.payloads('logs:unsubscribed'), [{ processName: NAME, subscriptionId: 7 }]);

    // Terminal error also echoes subscriptionId.
    fs.rmSync(outFile);
    fs.mkdirSync(outFile);
    const errSocket = connect('s-err');
    errSocket.trigger('logs:subscribe', { processName: NAME, subscriptionId: 'sub-9' });
    await until(() => errSocket.payloads('logs:terminal').length === 1);
    assert.deepEqual(errSocket.payloads('logs:terminal'), [
      { processName: NAME, subscriptionId: 'sub-9', reason: 'error', message: 'cannot read the log files (EISDIR)' },
    ]);
  });

  it('ignores a delayed logs:unsubscribe with an older subscriptionId and stops only on matching or omitted token', async (t) => {
    const { socket, registry, outFile, until, morePolls } = setup(t);
    fs.writeFileSync(outFile, 'first\n');
    socket.trigger('logs:subscribe', { processName: NAME, subscriptionId: 1 });
    socket.trigger('logs:subscribe', { processName: NAME, subscriptionId: 2 });
    const active = registry.get('s1');
    assert.equal(active?.subscriptionId, 2);

    // Delayed unsubscribe for token 1 must not stop token 2.
    socket.trigger('logs:unsubscribe', { processName: NAME, subscriptionId: 1 });
    assert.equal(registry.get('s1'), active);
    assert.deepEqual(socket.payloads('logs:unsubscribed'), []);

    await until(() => socket.lines().length === 1);
    fs.appendFileSync(outFile, 'still-alive\n');
    await until(() => socket.lines().length === 2);
    assert.deepEqual(socket.lines(), ['first', 'still-alive']);

    // Matching subscriptionId stops the stream and echoes processName + subscriptionId.
    socket.trigger('logs:unsubscribe', { processName: NAME, subscriptionId: 2 });
    assert.equal(registry.get('s1'), undefined);
    assert.deepEqual(socket.payloads('logs:unsubscribed'), [{ processName: NAME, subscriptionId: 2 }]);

    // Legacy unsubscribe without subscriptionId still stops a tokenized stream.
    socket.trigger('logs:subscribe', { processName: NAME, subscriptionId: 3 });
    socket.trigger('logs:unsubscribe');
    assert.equal(registry.get('s1'), undefined);
    assert.deepEqual(socket.payloads('logs:unsubscribed').at(-1), { processName: NAME, subscriptionId: 3 });
    await morePolls();
  });
});

describe('log flush (#451)', () => {
  it('echoes requestId on logs:flushed when provided', (t) => {
    const { socket, outFile } = setup(t);
    fs.writeFileSync(outFile, 'old\n');
    socket.trigger('logs:flush', { processName: NAME, requestId: 42 });
    assert.deepEqual(socket.payloads('logs:flushed'), [{ processName: NAME, requestId: 42, success: true }]);
  });

  it('empties both files and reports one success; a missing file is fine', (t) => {
    const { socket, outFile, errorFile } = setup(t);
    fs.writeFileSync(outFile, 'old\n');
    socket.trigger('logs:flush', { processName: NAME });
    assert.deepEqual(socket.payloads('logs:flushed'), [{ processName: NAME, success: true }]);
    assert.equal(fs.readFileSync(outFile, 'utf8'), '');
    assert.equal(fs.existsSync(errorFile), false);

    fs.writeFileSync(errorFile, 'bad\n');
    socket.trigger('logs:flush', { processName: NAME });
    assert.equal(socket.payloads('logs:flushed').length, 2);
    assert.equal(fs.readFileSync(errorFile, 'utf8'), '');
  });

  it('reports a failure with the error code only, and still empties the other file', (t) => {
    const { socket, outFile, errorFile } = setup(t);
    fs.mkdirSync(outFile);
    fs.writeFileSync(errorFile, 'bad\n');
    socket.trigger('logs:flush', { processName: NAME });
    assert.deepEqual(socket.payloads('logs:flushed'), [{ processName: NAME, success: false, reason: 'EISDIR' }]);
    assert.equal(fs.readFileSync(errorFile, 'utf8'), '');
  });

  it('shows every viewer the lines written right after a flush, also when the file is as long as before', async (t) => {
    const { socket, connect, outFile, errorFile, until } = setup(t);
    const other = connect('s2');
    fs.writeFileSync(outFile, 'before\npart');
    fs.writeFileSync(errorFile, '');
    // The flush of this file fails; the other must still work.
    const { truncateSync } = fs;
    t.mock.method(fs, 'truncateSync', (file, length) => {
      if (file === errorFile) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      truncateSync(file, length);
    });
    for (const viewer of [socket, other]) viewer.trigger('logs:subscribe', { processName: NAME });
    await until(() => socket.lines().length === 1 && other.lines().length === 1);
    socket.trigger('logs:flush', { processName: NAME });
    fs.appendFileSync(outFile, 'after\nmore\n'); // exactly the old length
    await until(() => socket.lines().length === 3 && other.lines().length === 3);
    assert.deepEqual(socket.lines(), ['before', 'after', 'more']);
    assert.deepEqual(other.lines(), ['before', 'after', 'more']);
    assert.deepEqual(socket.payloads('logs:flushed'), [{ processName: NAME, success: false, reason: 'EACCES' }]);
    assert.deepEqual(other.payloads('logs:flushed'), []);
  });
});

describe('log request validation', () => {
  const invalidPayloads = [
    null, undefined, [], NAME, 1, true,
    {}, { processName: null }, { processName: 1 },
    { processName: { toString: 7 } }, { processName: 'not-allowed' }, { processName: '__proto__' },
  ];
  for (const event of ['logs:subscribe', 'logs:flush']) {
    for (const payload of invalidPayloads) {
      it(`${event} rejects ${JSON.stringify(payload)}`, (t) => {
        const { socket, registry } = setup(t);
        assert.doesNotThrow(() => socket.trigger(event, payload));
        assert.deepEqual(socket.emitted.map((entry) => entry.event), ['logs:error']);
        assert.equal(typeof socket.emitted[0].payload.error, 'string');
        assert.deepEqual([...registry.entries()], []);
      });
    }
  }

  for (const lines of [null, {}, { toString: 7 }, [], true]) {
    it(`rejects invalid lines ${JSON.stringify(lines)} and preserves an existing stream`, (t) => {
      const { socket, registry } = setup(t);
      socket.trigger('logs:subscribe', { processName: NAME });
      const active = registry.get('s1');
      assert.doesNotThrow(() => socket.trigger('logs:subscribe', { processName: NAME, lines }));
      assert.equal(registry.get('s1'), active);
      assert.equal(socket.emitted.at(-1).event, 'logs:error');
    });
  }

  it('includes operation, processName, and correlation token on logs:error payloads', (t) => {
    const { socket } = setup(t);
    socket.trigger('logs:subscribe', { processName: 'not-allowed', subscriptionId: 11 });
    socket.trigger('logs:subscribe', { processName: NAME, lines: null, subscriptionId: 12 });
    socket.trigger('logs:flush', { processName: 'not-allowed', requestId: 21 });
    socket.trigger('logs:flush', { processName: 123, requestId: 22 });

    assert.deepEqual(socket.payloads('logs:error'), [
      { error: 'Invalid process: not-allowed', operation: 'subscribe', processName: 'not-allowed', subscriptionId: 11 },
      { error: 'Invalid log request: lines must be a number or string', operation: 'subscribe', processName: NAME, subscriptionId: 12 },
      { error: 'Invalid process: not-allowed', operation: 'flush', processName: 'not-allowed', requestId: 21 },
      { error: 'Invalid log request: processName must be a string', operation: 'flush', requestId: 22 },
    ]);
  });

  for (const [label, badToken] of [
    ['null', null],
    ['{}', {}],
    ['{toString:7}', { toString: 7 }],
    ['[]', []],
    ['true', true],
    ['empty string', ''],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ]) {
    it(`safely rejects untrusted token ${label} without throwing or stopping an active stream`, (t) => {
      const { socket, registry } = setup(t);
      socket.trigger('logs:subscribe', { processName: NAME, subscriptionId: 1 });
      const active = registry.get('s1');

      assert.doesNotThrow(() => socket.trigger('logs:subscribe', { processName: NAME, subscriptionId: badToken }));
      assert.equal(registry.get('s1'), active);
      assert.equal(socket.emitted.at(-1).event, 'logs:error');
      assert.equal(socket.emitted.at(-1).payload.operation, 'subscribe');
      assert.equal(socket.emitted.at(-1).payload.subscriptionId, undefined);

      assert.doesNotThrow(() => socket.trigger('logs:flush', { processName: NAME, requestId: badToken }));
      assert.equal(socket.emitted.at(-1).event, 'logs:error');
      assert.equal(socket.emitted.at(-1).payload.operation, 'flush');
      assert.equal(socket.emitted.at(-1).payload.requestId, undefined);

      assert.doesNotThrow(() => socket.trigger('logs:unsubscribe', { subscriptionId: badToken }));
      assert.equal(registry.get('s1'), active);
    });
  }

  for (const badUnsub of [123, 'bad', true, []]) {
    it(`safely ignores non-object logs:unsubscribe payload ${JSON.stringify(badUnsub)}`, (t) => {
      const { socket, registry } = setup(t);
      socket.trigger('logs:subscribe', { processName: NAME, subscriptionId: 1 });
      const active = registry.get('s1');
      assert.doesNotThrow(() => socket.trigger('logs:unsubscribe', badUnsub));
      assert.equal(registry.get('s1'), active);
    });
  }
});

it('lets the real registry run through createGatewayShutdown to a clean exit', async () => {
  const { createGatewayShutdown } = require('../src/gateway/gateway-shutdown');
  const registry = createLogStreamRegistry();
  const calls = [];
  registry.start('s1', 'p1', { stop: () => calls.push('tail stopped') });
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
  assert.deepEqual(calls, ['cancel', 'producers', 'tail stopped', 'producers', 'disconnect', 'notifier', 'listeners', 'exit:0']);
});
