const { it, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-chart-cadence');
const { getChartDataBuffer, shutdownAllBuffers, resumeAllBuffers, removeAllChartDataBuffers } = require('../src/storage/chart-data-buffer');

it('keeps chart array identities and writes at most twelve times per hour', async (t) => {
  const now = Date.now();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now });
  let syncRenames = 0;
  let asyncRenames = 0;
  const originalRenameSync = fs.renameSync;
  const originalRenameAsync = fs.promises.rename;
  const renameSync = mock.method(fs, 'renameSync', (...args) => {
    syncRenames++;
    return originalRenameSync(...args);
  });
  const renameAsync = mock.method(fs.promises, 'rename', (...args) => {
    asyncRenames++;
    return originalRenameAsync(...args);
  });
  const pair = '__testchartcadence__';
  const buffer = getChartDataBuffer('coinbase', pair);
  t.after(async () => {
    await removeAllChartDataBuffers();
    renameSync.mock.restore();
    renameAsync.mock.restore();
    mock.timers.reset();
  });

  buffer.processStatus({ market: { lastPrice: 7, atr1m: 1 } });
  const first = buffer.getData();
  mock.timers.tick(1000);
  buffer.processStatus({ market: { lastPrice: 8, atr1m: 2 } });
  const second = buffer.getData();
  assert.equal(second.priceHistory, first.priceHistory);
  assert.equal(second.atrHistory, first.atrHistory);
  mock.timers.tick(60 * 60 * 1000 - 1000);
  await buffer.shutdown();
  assert.equal(syncRenames, 0, 'periodic chart saves must not use synchronous renameSync');
  assert.ok(asyncRenames >= 1 && asyncRenames <= 12, `expected 1..12 async writes per hour, got ${asyncRenames}`);
  assert.ok(second.priceHistory.length >= 1);
});

it('bounds arrays during long runs and flushes latest points on shutdown and backup pause', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const pair = '__testcharttrim__';
  const buffer = getChartDataBuffer('coinbase', pair);
  const file = path.join(isolated.root, 'coinbase', pair, 'chart-data-buffer.json');
  t.after(async () => {
    await buffer.shutdown();
    await removeAllChartDataBuffers();
    mock.timers.reset();
    isolated.cleanup();
  });

  for (let i = 0; i < 4200; i++) {
    mock.timers.tick(1000);
    buffer.processStatus({ market: { lastPrice: i + 1, atr1m: i + 1 } });
  }
  assert.ok(buffer.getStats().pricePoints <= 3960);
  const latest = buffer.getData().priceHistory.at(-1).price;
  await buffer.shutdown();
  let persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(persisted.priceHistory.at(-1).price, latest);

  buffer.resume();
  mock.timers.tick(1000);
  buffer.processStatus({ market: { lastPrice: 9000, atr1m: 9000 } });
  await shutdownAllBuffers(); // The engine uses this for a backup pause.
  persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(persisted.priceHistory.at(-1).price, 9000);
  resumeAllBuffers();
});
