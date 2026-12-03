// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tryOwnerDirectoryLock, waitForLock, sweepLocksAtColdStart } = require('../src/file-lock');

const fixture = (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-file-lock-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'lock');
};

it('preserves an ownerless lock when its policy requires readable ownership', (t) => {
  const lock = fixture(t);
  fs.mkdirSync(lock);

  assert.equal(tryOwnerDirectoryLock(lock, {}), null);
  assert.deepEqual(fs.readdirSync(lock), []);
});

it('keeps locks from another hostname when the recorded PID is live or inaccessible', (t) => {
  const lock = fixture(t);
  const ownerPath = path.join(lock, 'owner.json');
  const otherPid = process.pid + 1;
  fs.mkdirSync(lock);
  fs.writeFileSync(ownerPath, JSON.stringify({ pid: otherPid, host: 'old-container' }));
  // The PID probe runs after the grace period. A fresh, fractional directory
  // mtime can fall just ahead of the millisecond clock used to check its age.
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, past, past);
  const probe = t.mock.method(process, 'kill', () => true);

  assert.equal(tryOwnerDirectoryLock(lock, { ownerlessMs: 1 }), null);
  assert.deepEqual(probe.mock.calls[0].arguments, [otherPid, 0]);
  probe.mock.mockImplementation(() => {
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
  });
  assert.equal(tryOwnerDirectoryLock(lock, { ownerlessMs: 1 }), null);
  assert.equal(probe.mock.callCount(), 2);
});

it('sweeps writer lock artifacts without touching restore state or unrelated files', (t) => {
  const dataDir = fixture(t);
  const placement = 'coinbase/BTC-USDC/placement-intents.json.lock';
  const scorecard = 'updown/scorecard/.maintenance-lock';
  const config = '.config-write.lock';
  const artifacts = [placement, scorecard, config].flatMap(lock => [lock, `${lock}.reclaim`, `${lock}.new-1-test`]);
  for (const lock of artifacts) {
    const dir = path.join(dataDir, lock);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, host: 'old-container' }));
  }
  const kept = [
    '.restore-owner-lock/1-12345678-1234-1234-1234-123456789012', '.restore-journal.json',
    'coinbase/BTC-USDC/placement-intents.json', `${placement}.notes`, `${placement}.reclaim-notes`,
    'elsewhere/.maintenance-lock', 'elsewhere/.config-write.lock',
  ];
  for (const file of kept) {
    const target = path.join(dataDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'preserve');
  }
  const outside = path.join(path.dirname(dataDir), 'outside');
  fs.mkdirSync(path.join(outside, 'placement-intents.json.lock'), { recursive: true });
  fs.symlinkSync(outside, path.join(dataDir, 'linked'), 'junction');
  const log = t.mock.method(console, 'log', () => {});

  sweepLocksAtColdStart(dataDir);
  sweepLocksAtColdStart(dataDir);

  const targets = artifacts.map(lock => path.join(dataDir, lock));
  assert.deepEqual(log.mock.calls.map(call => call.arguments[0]).sort(),
    targets.map(target => `Cleared stale lock at cold start: ${target}`).sort());
  for (const target of targets) assert.equal(fs.existsSync(target), false, target);
  for (const file of kept) assert.equal(fs.readFileSync(path.join(dataDir, file), 'utf8'), 'preserve', file);
  assert.equal(fs.existsSync(path.join(outside, 'placement-intents.json.lock')), true);
});

it('does not release a subsequent owner when a release is called twice', (t) => {
  const lock = fixture(t);
  const release = tryOwnerDirectoryLock(lock, { ownerlessMs: 30_000 });
  assert.ok(release);
  release();

  const releaseSuccessor = tryOwnerDirectoryLock(lock, {
    ownerlessMs: 30_000,
    metadata: { purpose: 'successor' },
  });
  assert.ok(releaseSuccessor);
  release();
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).purpose, 'successor');
  releaseSuccessor();
  assert.equal(fs.existsSync(lock), false);
});

it('bounds synchronous polling by the remaining wait time', () => {
  let now = 0;
  const intervals = [];
  const result = waitForLock(() => null, {
    waitMs: 8,
    pollMs: 5,
    now: () => now,
    sleep: (ms) => { intervals.push(ms); now += ms; },
  });

  assert.equal(result, null);
  assert.deepEqual(intervals, [5, 3]);
});
