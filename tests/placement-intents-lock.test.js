// @ts-check
// issue #1591 — placement-intents.json is mutated by the gateway and engine
// processes. Each mutation is load -> change -> rewrite, so without a
// cross-process lock concurrent writers lose each other's rows.

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/config/fund-paths');
const placementIntents = require('../src/storage/placement-intent-storage');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';
const INTENTS_PER_CHILD = 12;
const REPO_ROOT = path.join(__dirname, '..');

let tmpRoot;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-intents-lock-'));
  mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
});

afterEach(() => {
  mock.restoreAll();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// A child that walks its own COUNT seeded rows, resolving every second one and
// patching the rest, so its writes interleave with the other child's.
const CHILD = `
const path = require('path');
const fundPaths = require(path.join(process.env.REPO_ROOT, 'src/config/fund-paths'));
fundPaths.getExchangeDataDir = () => path.join(process.env.TMP_ROOT, process.env.EXCHANGE);
const st = require(path.join(process.env.REPO_ROOT, 'src/storage/placement-intent-storage'));
(async () => {
  for (let i = 0; i < Number(process.env.COUNT); i++) {
    const id = process.env.LABEL + '-' + i;
    if (i % 2 === 0) st.resolvePlacementIntent(process.env.EXCHANGE, process.env.PAIR, id);
    else await st.updatePlacementIntentAsync(process.env.EXCHANGE, process.env.PAIR, id, { reason: 'patched' });
  }
})();
`;

/** @returns {Promise<void>} */
const runChild = (label, count) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['-e', CHILD], {
    env: { ...process.env, REPO_ROOT, TMP_ROOT: tmpRoot, EXCHANGE, PAIR, LABEL: label, COUNT: String(count) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  child.on('close', code => (code === 0 ? resolve() : reject(new Error(`child ${label} exited ${code}: ${stderr}`))));
});

describe('placement intents cross-process lock', () => {
  it('two processes updating and resolving concurrently end with exactly the surviving rows', async () => {
    placementIntents.savePlacementIntents(['a', 'b'].flatMap(l => Array.from({ length: INTENTS_PER_CHILD }, (_, i) => ({ id: `${l}-${i}`, reason: null }))), EXCHANGE, PAIR);

    await Promise.all([runChild('a', INTENTS_PER_CHILD), runChild('b', INTENTS_PER_CHILD)]);

    const survivors = placementIntents.loadPlacementIntents(EXCHANGE, PAIR).map(i => `${i.id}:${i.reason}`).sort();
    const expected = ['a', 'b'].flatMap(l => Array.from({ length: INTENTS_PER_CHILD / 2 }, (_, n) => `${l}-${n * 2 + 1}:patched`)).sort();
    assert.deepEqual(survivors, expected);
    assert.equal(fs.existsSync(`${placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR)}.lock`), false);
  });

  it('reclaims a lock left by a dead process from another hostname', async () => {
    const lock = `${placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR)}.lock`;
    fs.mkdirSync(lock, { recursive: true });
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
    fs.writeFileSync(path.join(lock, `${deadPid}-${randomUUID()}`), JSON.stringify({ host: 'old-container' }));

    // The synchronous lock path, still used by resolvePlacementIntent.
    placementIntents.savePlacementIntents([{ id: 'stale' }], EXCHANGE, PAIR);
    assert.equal(placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, 'stale')?.id, 'stale');
    assert.equal(fs.existsSync(lock), false);

    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, `${deadPid}-${randomUUID()}`), JSON.stringify({ host: 'old-container' }));
    const recorded = await placementIntents.recordPlacementIntentIfUnblockedAsync({ exchange: EXCHANGE, pair: PAIR, action: 'x' });
    const intent = /** @type {any} */ (recorded).intent;
    assert.equal(placementIntents.loadPlacementIntents(EXCHANGE, PAIR)[0].id, intent.id);
    assert.equal(fs.existsSync(lock), false);
  });

  it('honours the deadline while a live owner holds the lock', () => {
    const lock = `${placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR)}.lock`;
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, `${process.pid}-${randomUUID()}`), JSON.stringify({ host: os.hostname() }));
    const realNow = Date.now.bind(Date);
    let skew = 0;
    mock.method(Date, 'now', () => (skew += 4000, realNow() + skew));

    assert.throws(() => placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, 'x'), /still held/);
  });

  it('recordPlacementIntentIfUnblockedAsync and resolvePlacementIntentAsync wait without blocking the event loop', async () => {
    const file = placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR);
    const lock = `${file}.lock`;
    const { tryLock } = require('../src/storage/file-lock');
    const release = tryLock(lock);
    assert.ok(release);

    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
      release();
    }, 15);

    const recorded = await placementIntents.recordPlacementIntentIfUnblockedAsync({ exchange: EXCHANGE, pair: PAIR, action: 'async-test' });
    assert.equal(timerFired, true, 'timer must run while recordPlacementIntentIfUnblockedAsync waits for the lock');
    assert.ok('intent' in recorded);
    const intent = /** @type {any} */ (recorded.intent);
    assert.equal(placementIntents.loadPlacementIntents(EXCHANGE, PAIR)[0].id, intent.id);

    const release2 = tryLock(lock);
    assert.ok(release2);
    let timerFired2 = false;
    setTimeout(() => {
      timerFired2 = true;
      release2();
    }, 15);

    const removed = await placementIntents.resolvePlacementIntentAsync(EXCHANGE, PAIR, intent.id);
    assert.equal(timerFired2, true, 'timer must run while resolvePlacementIntentAsync waits for the lock');
    assert.equal(removed?.id, intent.id);
    assert.deepEqual(placementIntents.loadPlacementIntents(EXCHANGE, PAIR), []);
  });

  it('placeWithUnknownReconcile re-checks blocking intents under the async lock before submitting', async () => {
    const { placeWithUnknownReconcile } = require('../src/storage/place-with-reconcile');
    const { tryLock } = require('../src/storage/file-lock');
    const file = placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR);
    const lock = `${file}.lock`;
    const release = tryLock(lock);
    assert.ok(release);

    let placeCalled = false;
    const placementPromise = placeWithUnknownReconcile(
      /** @type {any} */ ({ name: EXCHANGE, findOrderByClientOrderId: async () => null }),
      PAIR,
      async () => {
        placeCalled = true;
        return { success: true, orderId: 'should-not-submit', status: 'OPEN', clientOrderId: null, baseSize: 1, limitPrice: 100 };
      },
      { intent: { exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 1 } },
    );

    // While placementPromise is awaiting the lock, another writer persists an unresolved intent.
    setTimeout(() => {
      placementIntents.savePlacementIntents([{
        id: 'concurrent-unresolved',
        instanceId: 'other-instance',
        status: placementIntents.PLACEMENT_INTENT_STATUS.UNRESOLVED,
        exchange: EXCHANGE,
        pair: PAIR,
        action: 'body_tp',
        clientOrderId: 'coid-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }], EXCHANGE, PAIR);
      release();
    }, 15);

    const result = await placementPromise;
    assert.equal(placeCalled, false, 'order must not be submitted when an unresolved intent appeared during lock wait');
    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    assert.equal(result.blockedByIntentId, 'concurrent-unresolved');
    assert.deepEqual(
      placementIntents.loadPlacementIntents(EXCHANGE, PAIR).map(i => i.id),
      ['concurrent-unresolved'],
      'blocked placement must not append its own dispatching intent',
    );
  });
});
