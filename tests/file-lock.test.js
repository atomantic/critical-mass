// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  EMPTY_LOCK_GRACE_MS, tryLock, acquireLock, acquireLockAsync, readLockOwner, waitForLock, waitForLockAsync, sweepLocksAtColdStart,
} = require('../src/storage/file-lock');

const fixture = (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-file-lock-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'lock');
};

/** A lock directory holding one owner identity, as a crashed or live process leaves it. */
const ownedBy = (lock, pid, body = '{}') => {
  const name = `${pid}-${randomUUID()}`;
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, name), body);
  return name;
};

const deadPid = () => /** @type {number} */ (spawnSync(process.execPath, ['-e', '0']).pid);

it('publishes one owner identity with metadata and removes the directory on release', (t) => {
  const lock = fixture(t);
  const release = tryLock(lock, { metadata: { purpose: 'test' } });
  assert.ok(release);
  const [identity] = fs.readdirSync(lock);
  assert.match(identity, new RegExp(`^${process.pid}-[0-9a-f-]{36}$`));
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), ['lock'], 'no candidate directory is left behind');
  const owner = readLockOwner(lock);
  assert.equal(owner?.pid, process.pid);
  assert.equal(owner?.purpose, 'test');
  assert.equal(owner?.host, os.hostname());
  assert.equal(tryLock(lock), null, 'a held lock excludes a second owner, including this process');
  release();
  assert.equal(fs.existsSync(lock), false);
});

it('reclaims a lock whose owner the OS reports dead, on the first attempt', (t) => {
  const lock = fixture(t);
  const pid = deadPid();
  const stale = ownedBy(lock, pid);
  const reclaimed = [];

  const release = tryLock(lock, { onReclaim: (dead) => reclaimed.push(dead) });

  assert.ok(release);
  assert.deepEqual(reclaimed, [pid]);
  assert.equal(fs.readdirSync(lock).includes(stale), false);
  release();
});

it('never reclaims a live, inaccessible or old owner', (t) => {
  const lock = fixture(t);
  const otherPid = process.pid + 1;
  const owner = ownedBy(lock, otherPid);
  const past = new Date(0);
  fs.utimesSync(lock, past, past);
  const probe = t.mock.method(process, 'kill', () => true);

  assert.equal(tryLock(lock), null);
  assert.deepEqual(probe.mock.calls[0].arguments, [otherPid, 0]);
  probe.mock.mockImplementation(() => {
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
  });
  assert.equal(tryLock(lock), null);
  assert.deepEqual(fs.readdirSync(lock), [owner]);
});

it('a stale reclaimer cannot retire a successor that published after its observation', (t) => {
  const lock = fixture(t);
  const pid = deadPid();
  ownedBy(lock, pid);
  // Pause this contender right after it observes the dead owner, and let another
  // contender reclaim and publish first.
  const readdir = fs.readdirSync;
  let successor = null;
  t.mock.method(fs, 'readdirSync', /** @type {(...args: Parameters<typeof readdir>) => ReturnType<typeof readdir>} */ ((...args) => {
    const names = readdir(...args);
    if (!successor && String(args[0]) === lock && names.length) {
      t.mock.restoreAll();
      successor = tryLock(lock, { metadata: { purpose: 'successor' } });
    }
    return names;
  }));

  assert.equal(tryLock(lock), null);
  assert.ok(successor);
  assert.equal(readLockOwner(lock)?.purpose, 'successor');
  successor();
  assert.equal(fs.existsSync(lock), false);
});

it('honors an empty lock directory only during its grace period', (t) => {
  const lock = fixture(t);
  fs.mkdirSync(lock);
  assert.equal(tryLock(lock), null, 'a retirement in progress or a legacy mkdir writer');
  const expired = new Date(Date.now() - EMPTY_LOCK_GRACE_MS - 1000);
  fs.utimesSync(lock, expired, expired);
  const release = tryLock(lock);
  assert.ok(release, 'a crash-abandoned empty lock no longer wedges writers');
  release();
});

it('waits on unrecognized contents, or throws when the caller requires a known owner', (t) => {
  const lock = fixture(t);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: deadPid() }));

  assert.equal(tryLock(lock), null);
  assert.throws(() => tryLock(lock, { invalidOwner: () => new Error('unrecognized owner') }), /unrecognized owner/);
  assert.deepEqual(fs.readdirSync(lock), ['owner.json']);
  assert.equal(readLockOwner(lock), null);
});

it('does not release a subsequent owner when a release is called twice', (t) => {
  const lock = fixture(t);
  const release = tryLock(lock);
  assert.ok(release);
  release();

  const releaseSuccessor = tryLock(lock, { metadata: { purpose: 'successor' } });
  assert.ok(releaseSuccessor);
  release();
  assert.equal(readLockOwner(lock)?.purpose, 'successor');
  releaseSuccessor();
  assert.equal(fs.existsSync(lock), false);
});

it('acquireLock gives up after its wait while a live owner holds the lock', (t) => {
  const lock = fixture(t);
  const release = tryLock(lock);
  assert.equal(acquireLock(lock, { waitMs: 30, pollMs: 5 }), null);
  release?.();
  const next = acquireLock(lock, { waitMs: 0, pollMs: 5 });
  assert.ok(next);
  next();
});

it('sweeps writer lock artifacts without touching restore state or unrelated files', (t) => {
  const dataDir = fixture(t);
  const placement = 'coinbase/BTC-USDC/placement-intents.json.lock';
  const scorecard = 'updown/scorecard/.maintenance-lock';
  const config = '.config-write.lock';
  const artifacts = [placement, scorecard, config].flatMap(lock => [lock, `${lock}.reclaim`, `${lock}.new-1-test`]);
  for (const lock of artifacts) ownedBy(path.join(dataDir, lock), process.pid);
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

it('acquireLockAsync waits without blocking the event loop so timers fire and release the lock', async (t) => {
  const lock = fixture(t);
  const release = tryLock(lock);
  assert.ok(release);

  let timerRan = false;
  setTimeout(() => {
    timerRan = true;
    release();
  }, 15);

  const next = await acquireLockAsync(lock, { waitMs: 500, pollMs: 5 });
  assert.equal(timerRan, true, 'event-loop timer must fire while acquireLockAsync is waiting');
  assert.ok(next);
  next();
  assert.equal(fs.existsSync(lock), false);
});

it('acquireLockAsync returns null after waitMs while a live owner holds the lock', async (t) => {
  const lock = fixture(t);
  const release = tryLock(lock);
  assert.ok(release);
  assert.equal(await acquireLockAsync(lock, { waitMs: 30, pollMs: 5 }), null);
  release();
});

it('waitForLockAsync backs off exponentially bounded by maxPollMs and remaining wait time', async () => {
  let now = 0;
  const intervals = [];
  const result = await waitForLockAsync(() => null, {
    waitMs: 50,
    pollMs: 5,
    maxPollMs: 15,
    now: () => now,
    sleep: async (ms) => { intervals.push(ms); now += ms; },
  });

  assert.equal(result, null);
  assert.deepEqual(intervals, [5, 10, 15, 15, 5]);
});

it('withConfigWriteLockAsync and applyStagedFilesAsync wait without blocking the event loop', async (t) => {
  const { withConfigWriteLockAsync, CONFIG_LOCK_DIR } = require('../src/config/config-utils');
  const { applyStagedFilesAsync, OWNER_DIR, OWNER_PREFIX } = require('../src/backup/restore-apply');

  const dataDir = fixture(t);
  fs.mkdirSync(dataDir, { recursive: true });

  // Config write lock contention: event-loop timer releases the lock while waiting.
  const releaseConfig = tryLock(path.join(dataDir, CONFIG_LOCK_DIR));
  assert.ok(releaseConfig);
  let configTimerFired = false;
  setTimeout(() => {
    configTimerFired = true;
    releaseConfig();
  }, 15);
  const configResult = await withConfigWriteLockAsync(dataDir, () => 'updated', 500);
  assert.equal(configTimerFired, true);
  assert.equal(configResult, 'updated');

  // Restore ownership contention: event-loop timer releases ownership while applyStagedFilesAsync waits.
  const stageDir = path.join(dataDir, '.restore-temp-test');
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(path.join(stageDir, 'restored.txt'), 'hello');
  const releaseRestore = tryLock(path.join(dataDir, OWNER_DIR), { candidatePrefix: path.join(dataDir, OWNER_PREFIX) });
  assert.ok(releaseRestore);
  let restoreTimerFired = false;
  setTimeout(() => {
    restoreTimerFired = true;
    releaseRestore();
  }, 15);
  const applied = await applyStagedFilesAsync({ dataDir, stageDir, ownershipWaitMs: 500 });
  assert.equal(restoreTimerFired, true);
  assert.equal(applied.success, true);
  assert.equal(fs.readFileSync(path.join(dataDir, 'restored.txt'), 'utf8'), 'hello');
});
