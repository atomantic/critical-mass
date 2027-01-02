// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, stopOnExit } = require('./temp-dir');
const { appendScorecardRecord } = require('../../../src/updown/scorecard-maintenance');


// Each append finishes sooner than the one before it, so appends that were not
// ordered in process would land newest first.
const slowerFirst = (t) => {
  const original = fs.promises.appendFile;
  let calls = 0;
  t.mock.method(fs.promises, 'appendFile', /** @type {(...args: Parameters<typeof original>) => ReturnType<typeof original>} */ (async (...args) => {
    const delay = Math.max(0, 40 - calls++ * 5);
    await new Promise(resolve => setTimeout(resolve, delay));
    return original(...args);
  }));
};

it('concurrent batched appends land as whole lines in call order, with no lock directory', async (t) => {
  const directory = tempDir(t, 'scorecard-append-');
  const file = path.join(directory, '2026-01-01.jsonl');
  slowerFirst(t);
  const batches = Array.from({ length: 8 }, (_, b) =>
    Array.from({ length: 5 }, (_, r) => ({ type: 'prediction', id: `b${b}-r${r}`, pad: 'x'.repeat(2000) })));

  await Promise.all([
    ...batches.slice(0, 4).map(batch => appendScorecardRecord(directory, file, batch)),
    appendScorecardRecord(directory, file, { type: 'outcome', id: 'single' }),
    ...batches.slice(4).map(batch => appendScorecardRecord(directory, file, batch)),
  ]);

  const lines = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(lines.pop(), '', 'the journal ends with a newline');
  const ids = lines.map(line => JSON.parse(line).id);
  assert.deepEqual(ids, [
    ...batches.slice(0, 4).flat().map(row => row.id),
    'single',
    ...batches.slice(4).flat().map(row => row.id),
  ]);
  assert.deepEqual(fs.readdirSync(directory), ['2026-01-01.jsonl']);
});

it('a failed append rejects its own caller and the next append still runs', async (t) => {
  const directory = tempDir(t, 'scorecard-append-');
  const file = path.join(directory, '2026-01-01.jsonl');
  const missing = path.join(directory, 'missing', '2026-01-01.jsonl');

  const failed = appendScorecardRecord(directory, missing, { type: 'prediction', id: 'lost' });
  const next = appendScorecardRecord(directory, file, { type: 'prediction', id: 'kept' });

  await assert.rejects(failed, { code: 'ENOENT' });
  await next;
  assert.deepEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({ type: 'prediction', id: 'kept' }) + '\n');
});

// Before in-process ordering, hydration waited on the cross-process lock an
// in-flight append held. A stop() + start() must still see that append.
it('a restart hydrates an append that was still running when the scorecard stopped', async (t) => {
  const { createScorecard } = require('../../../src/updown/scorecard');
  const directory = tempDir(t, 'scorecard-append-');
  const original = fs.promises.appendFile;
  t.mock.method(fs.promises, 'appendFile', /** @type {(...args: Parameters<typeof original>) => ReturnType<typeof original>} */ (async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 100));
    return original(...args);
  }));
  const scorecard = createScorecard({
    io: { to: () => ({ emit: () => {} }) },
    lastPriceFn: () => 100,
    scorecardDir: directory,
    retentionLogger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  stopOnExit(t, scorecard);

  await scorecard.start(() => null);
  scorecard.recordPrediction({ score: 20, type: 'BUY', confidence: 0.8, timeframes: {} }, 'signal_change');
  scorecard.stop();
  await scorecard.start(() => null);

  assert.equal(scorecard.getMetrics().totalPredictions, 1);
});

// A stalled write must not hold startup: a refused source switch restarts the
// scorecard while the append it timed out on is still running.
it('startup hydrates after a bounded wait when an append stalls', async (t) => {
  const { createScorecard } = require('../../../src/updown/scorecard');
  /** @type {any} */
  let scorecard = null;
  // Registered before tempDir so the scorecard stops before its directory is removed.
  t.after(() => scorecard?.stop());
  const directory = tempDir(t, 'scorecard-append-');
  /** @type {() => void} */
  let release = () => {};
  const { promise: stalled, resolve: resolveStalled } = Promise.withResolvers();
  release = () => resolveStalled(undefined);
  const original = fs.promises.appendFile;
  /** @type {Promise<unknown>[]} */
  const writes = [];
  t.mock.method(fs.promises, 'appendFile', /** @type {(...args: Parameters<typeof original>) => ReturnType<typeof original>} */ (async (...args) => {
    await stalled;
    const write = original(...args);
    writes.push(write);
    return write;
  }));
  scorecard = createScorecard({
    io: { to: () => ({ emit: () => {} }) },
    lastPriceFn: () => 100,
    scorecardDir: directory,
    retentionLogger: { info: () => {}, warn: () => {}, error: () => {} },
    appendSettleWaitMs: 50,
  });

  await scorecard.start(() => null);
  scorecard.recordPrediction({ score: 20, type: 'BUY', confidence: 0.8, timeframes: {} }, 'signal_change');
  scorecard.stop();
  const restarted = scorecard.start(() => null).then(() => 'started');
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let guard;
  const outcome = await Promise.race([
    restarted,
    new Promise(resolve => { guard = setTimeout(() => resolve('blocked'), 2000); }),
  ]);
  clearTimeout(guard);
  release();
  assert.equal(outcome, 'started');
  await restarted;
  // The released write must land before the temp dir goes away.
  await new Promise(resolve => setImmediate(resolve));
  await Promise.allSettled(writes);
});
