const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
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
});
