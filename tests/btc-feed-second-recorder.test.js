// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSecondRecorder } = require('../src/btc-feed/second-recorder');

const T = Date.UTC(2026, 10, 29, 12, 0, 0);
const silent = { warn: () => {} };

const make = (over = {}) => {
  const lines = [];
  const warns = [];
  const recorder = createSecondRecorder({
    dir: '/d',
    logger: { warn: (m) => warns.push(m) },
    append: async (file, line) => { lines.push([file, line]); },
    ...over,
  });
  return { recorder, lines, warns };
};

describe('second recorder', () => {
  it('writes one line per second with nulls for silent sources', async () => {
    const { recorder, lines } = make();
    recorder.record({ t: T, coinbase: 100.5, index: null, btcUsd: 101 });
    await recorder.pause();
    assert.deepEqual(lines, [[path.join('/d', 'seconds-2026-11-29.jsonl'), '{"t":1795953600000,"coinbase":100.5,"index":null,"btcUsd":101}\n']]);
  });

  it('skips all-null seconds', async () => {
    const { recorder, lines } = make();
    recorder.record({ t: T, coinbase: null, index: null, btcUsd: null });
    await recorder.pause();
    assert.equal(lines.length, 0);
  });

  it('pause queues and resume flushes in order', async () => {
    const { recorder, lines } = make();
    await recorder.pause();
    recorder.record({ t: T, coinbase: 1, index: null, btcUsd: null });
    recorder.record({ t: T + 1000, coinbase: 2, index: null, btcUsd: null });
    assert.equal(lines.length, 0);
    recorder.resume();
    await new Promise((r) => setImmediate(r));
    await recorder.pause();
    assert.deepEqual(lines.map(([, l]) => JSON.parse(l).coinbase), [1, 2]);
  });

  it('a failed append costs that line only', async () => {
    const seen = [];
    const { recorder, warns } = make({
      append: async (file, line) => {
        if (JSON.parse(line).coinbase === 1) throw new Error('disk full');
        seen.push(line);
      },
    });
    recorder.record({ t: T, coinbase: 1, index: null, btcUsd: null });
    recorder.record({ t: T + 1000, coinbase: 2, index: null, btcUsd: null });
    await new Promise((r) => setImmediate(r));
    await recorder.pause();
    assert.equal(seen.length, 1);
    assert.equal(JSON.parse(seen[0]).coinbase, 2);
    assert.equal(warns.length, 1);
  });

  it('caps the queue, warning when dropping starts and how many were lost once it drains', async () => {
    const { recorder, lines, warns } = make();
    await recorder.pause();
    for (let i = 0; i < 3602; i++) recorder.record({ t: T + i * 1000, coinbase: i, index: null, btcUsd: null });
    assert.equal(warns.length, 1);
    assert.match(warns[0], /queue is full/);
    recorder.resume();
    await new Promise((r) => setImmediate(r));
    await recorder.pause();
    assert.equal(lines.length, 3600);
    assert.equal(JSON.parse(lines[0][1]).coinbase, 2);
    assert.equal(warns.length, 2);
    assert.match(warns[1], /2 oldest line\(s\) dropped/);
  });

  it('creates its directory when first needed, not on every append', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'second-recorder-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'btc-feed');
    const mkdir = t.mock.method(fs.promises, 'mkdir');
    const recorder = createSecondRecorder({ dir, logger: { warn: assert.fail } });
    for (let s = 0; s < 5; s++) {
      recorder.record({ t: T + s * 1000, coinbase: s, index: null, btcUsd: null });
      await recorder.pause(); // the line just recorded is the append in flight
      recorder.resume();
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
