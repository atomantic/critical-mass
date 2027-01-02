const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { saveRegimeRunningFlag, getRegimeRunningFlagPath, shouldAutoResumeRegime } = require('../src/shared-utils');

describe('saveRegimeRunningFlag', () => {
  it('publishes through a temporary file and rename, keeping the flag content shape', (t) => {
    const renames = [];
    const realRename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => { renames.push([from, to]); return realRename(from, to); });

    saveRegimeRunningFlag('coinbase', 'FLAG-TEST', true);
    const flagPath = getRegimeRunningFlagPath('coinbase', 'FLAG-TEST');
    t.after(() => fs.rmSync(flagPath, { force: true }));

    assert.equal(renames.length, 1);
    assert.notEqual(renames[0][0], flagPath, 'bytes are staged in a temporary sibling first');
    assert.equal(renames[0][1], flagPath);
    const body = JSON.parse(fs.readFileSync(flagPath, 'utf8'));
    assert.deepEqual(Object.keys(body).sort(), ['running', 'startedAt']);
    assert.equal(body.running, true);
    assert.equal(shouldAutoResumeRegime('coinbase', 'FLAG-TEST'), true);

    saveRegimeRunningFlag('coinbase', 'FLAG-TEST', false);
    assert.equal(shouldAutoResumeRegime('coinbase', 'FLAG-TEST'), false);
  });

  it('flushes the fund directory after removal and tolerates a repeated stop', (t) => {
    saveRegimeRunningFlag('coinbase', 'FLAG-TEST', true);
    const dir = path.dirname(getRegimeRunningFlagPath('coinbase', 'FLAG-TEST'));
    const opened = new Map();
    const synced = [];
    const realOpen = fs.openSync;
    const realFsync = fs.fsyncSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = realOpen(file, ...args);
      opened.set(fd, file);
      return fd;
    });
    // skip-fsync replaces fsyncSync in tests, so record calls rather than I/O.
    t.mock.method(fs, 'fsyncSync', (fd) => { synced.push(opened.get(fd)); return realFsync(fd); });

    saveRegimeRunningFlag('coinbase', 'FLAG-TEST', false);
    assert.doesNotThrow(() => saveRegimeRunningFlag('coinbase', 'FLAG-TEST', false));
    assert.deepEqual(synced, [dir, dir]);
    assert.equal(shouldAutoResumeRegime('coinbase', 'FLAG-TEST'), false);
  });
});
