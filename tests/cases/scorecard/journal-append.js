// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { appendScorecardRecord } = require('../../../src/updown/scorecard-maintenance');

const tempDir = (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-append-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};

// Each append finishes sooner than the one before it, so appends that were not
// ordered in process would land newest first.
const slowerFirst = (t) => {
  const original = fs.promises.appendFile;
  let calls = 0;
  t.mock.method(fs.promises, 'appendFile', async (...args) => {
    const delay = Math.max(0, 40 - calls++ * 5);
    await new Promise(resolve => setTimeout(resolve, delay));
    return original(...args);
  });
};

it('concurrent batched appends land as whole lines in call order, with no lock directory', async (t) => {
  const directory = tempDir(t);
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
  const directory = tempDir(t);
  const file = path.join(directory, '2026-01-01.jsonl');
  const missing = path.join(directory, 'missing', '2026-01-01.jsonl');

  const failed = appendScorecardRecord(directory, missing, { type: 'prediction', id: 'lost' });
  const next = appendScorecardRecord(directory, file, { type: 'prediction', id: 'kept' });

  await assert.rejects(failed, { code: 'ENOENT' });
  await next;
  assert.deepEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({ type: 'prediction', id: 'kept' }) + '\n');
});
