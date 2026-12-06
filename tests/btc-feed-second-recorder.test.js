// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSecondRecorder, DEFAULT_FLUSH_INTERVAL_MS } = require('../src/btc-feed/second-recorder');

const T = Date.UTC(2026, 10, 29, 12, 0, 0);
const silent = { warn: () => {} };

const parseBatchLines = (batches) => batches.flatMap(([file, payload]) =>
  payload.trim().split('\n').map((line) => [file, line]));

const make = (over = {}) => {
  const batches = [];
  const warns = [];
  const recorder = createSecondRecorder({
    dir: '/d',
    logger: { warn: (m) => warns.push(m) },
    append: async (file, payload) => { batches.push([file, payload]); },
    ...over,
  });
  return { recorder, batches, warns };
};

describe('second recorder', () => {
  it('buffers multiple seconds and flushes them in a single batched append on the timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { recorder, batches } = make();
    recorder.record({ t: T, coinbase: 100.5, index: null, btcUsd: 101 });
    recorder.record({ t: T + 1000, coinbase: 101.25, index: 101, btcUsd: null });
    recorder.record({ t: T + 2000, coinbase: null, index: 102, btcUsd: 102.5 });
    assert.equal(batches.length, 0, 'lines stay buffered before flushIntervalMs');

    t.mock.timers.tick(DEFAULT_FLUSH_INTERVAL_MS);
    await recorder.flush();

    assert.equal(batches.length, 1, 'all 3 seconds written in a single append');
    assert.equal(batches[0][0], path.join('/d', 'seconds-2026-11-29.jsonl'));
    assert.equal(
      batches[0][1],
      '{"t":1795953600000,"coinbase":100.5,"index":null,"btcUsd":101}\n'
      + '{"t":1795953601000,"coinbase":101.25,"index":101,"btcUsd":null}\n'
      + '{"t":1795953602000,"coinbase":null,"index":102,"btcUsd":102.5}\n',
    );
  });

  it('splits batched flushes cleanly across UTC day boundaries', async () => {
    const midnight = Date.UTC(2026, 10, 30, 0, 0, 0);
    const { recorder, batches } = make();
    recorder.record({ t: midnight - 2000, coinbase: 1, index: null, btcUsd: null });
    recorder.record({ t: midnight - 1000, coinbase: 2, index: null, btcUsd: null });
    recorder.record({ t: midnight, coinbase: 3, index: null, btcUsd: null });
    recorder.record({ t: midnight + 1000, coinbase: 4, index: null, btcUsd: null });
    await recorder.flush();

    assert.equal(batches.length, 2, 'one append per UTC day file');
    assert.equal(batches[0][0], path.join('/d', 'seconds-2026-11-29.jsonl'));
    assert.deepEqual(batches[0][1].trim().split('\n').map((l) => JSON.parse(l).coinbase), [1, 2]);
    assert.equal(batches[1][0], path.join('/d', 'seconds-2026-11-30.jsonl'));
    assert.deepEqual(batches[1][1].trim().split('\n').map((l) => JSON.parse(l).coinbase), [3, 4]);
  });

  it('skips all-null seconds', async () => {
    const { recorder, batches } = make();
    recorder.record({ t: T, coinbase: null, index: null, btcUsd: null });
    await recorder.flush();
    assert.equal(batches.length, 0);
  });

  it('pause flushes pre-pause buffered lines before resolving, holds post-pause lines, and resume flushes them', async () => {
    const { recorder, batches } = make();
    recorder.record({ t: T, coinbase: 100.5, index: null, btcUsd: 101 });
    recorder.record({ t: T + 1000, coinbase: 101, index: null, btcUsd: null });
    assert.equal(batches.length, 0, 'lines are buffered before pause');

    await recorder.pause();
    assert.equal(batches.length, 1, 'pause drains pre-pause buffer before resolving');
    assert.deepEqual(parseBatchLines(batches).map(([, l]) => JSON.parse(l).coinbase), [100.5, 101]);

    // Lines arriving while paused must stay queued (even across a repeated pause/flush).
    recorder.record({ t: T + 2000, coinbase: 1, index: null, btcUsd: null });
    recorder.record({ t: T + 3000, coinbase: 2, index: null, btcUsd: null });
    await recorder.pause();
    await recorder.flush();
    assert.equal(batches.length, 1, 'no writes occur while paused');

    recorder.resume();
    await recorder.flush();
    assert.equal(batches.length, 2);
    assert.deepEqual(parseBatchLines(batches).map(([, l]) => JSON.parse(l).coinbase), [100.5, 101, 1, 2]);
  });

  it('a failed batch append warns and does not prevent subsequent flushes', async () => {
    const seen = [];
    let attempt = 0;
    const { recorder, warns } = make({
      append: async (_file, payload) => {
        attempt++;
        if (attempt === 1) throw new Error('disk full');
        seen.push(payload);
      },
    });
    recorder.record({ t: T, coinbase: 1, index: null, btcUsd: null });
    await recorder.flush();
    recorder.record({ t: T + 1000, coinbase: 2, index: null, btcUsd: null });
    await recorder.flush();
    assert.equal(seen.length, 1);
    assert.equal(JSON.parse(seen[0]).coinbase, 2);
    assert.equal(warns.length, 1);
  });

  it('caps the queue, warning when dropping starts and how many were lost once it drains', async () => {
    const { recorder, batches, warns } = make();
    await recorder.pause();
    for (let i = 0; i < 3602; i++) recorder.record({ t: T + i * 1000, coinbase: i, index: null, btcUsd: null });
    assert.equal(warns.length, 1);
    assert.match(warns[0], /queue is full/);
    recorder.resume();
    await recorder.flush();
    const lines = parseBatchLines(batches);
    assert.equal(batches.length, 1, 'all 3600 lines drained in one batched append');
    assert.equal(lines.length, 3600);
    assert.equal(JSON.parse(lines[0][1]).coinbase, 2);
    assert.equal(warns.length, 2);
    assert.match(warns[1], /2 oldest line\(s\) dropped/);
  });

  it('creates its directory when first needed, not on every flush', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'second-recorder-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'btc-feed');
    const mkdir = t.mock.method(fs.promises, 'mkdir');
    const recorder = createSecondRecorder({ dir, logger: { warn: assert.fail } });
    for (let s = 0; s < 5; s++) {
      recorder.record({ t: T + s * 1000, coinbase: s, index: null, btcUsd: null });
      await recorder.flush();
    }
    assert.equal(mkdir.mock.callCount(), 1);
    const lines = fs.readFileSync(path.join(dir, 'seconds-2026-11-29.jsonl'), 'utf8').trim().split('\n');
    assert.deepEqual(lines.map((line) => JSON.parse(line).coinbase), [0, 1, 2, 3, 4]);
  });

  it('prune deletes files older than 30 days and keeps index-* files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'second-recorder-'));
    try {
      for (const n of ['seconds-2026-10-01.jsonl', 'seconds-2026-10-29.jsonl', 'seconds-2026-10-30.jsonl', 'seconds-2026-11-29.jsonl', 'index-2026-01-01.jsonl']) fs.writeFileSync(path.join(dir, n), '');
      const recorder = createSecondRecorder({ dir, logger: silent, now: () => T });
      assert.equal(await recorder.prune(), 2);
      assert.deepEqual(fs.readdirSync(dir).sort(), ['index-2026-01-01.jsonl', 'seconds-2026-10-30.jsonl', 'seconds-2026-11-29.jsonl']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
