const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { WRITER_PREFIX, OFFLINE_NAME, registerDataWriter, reserveForOfflineMaintenance } = require('../src/data-writer-fence');
const { isRestoreBookkeeping } = require('../src/restore-apply');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-writer-fence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('independent writer registrations both exclude offline maintenance', (t) => {
  const root = fixture(t);
  const releaseFirst = registerDataWriter(root);
  const releaseSecond = registerDataWriter(root);
  assert.throws(() => reserveForOfflineMaintenance(root), /registrations remain/);
  releaseFirst();
  releaseFirst();
  assert.throws(() => reserveForOfflineMaintenance(root), /registrations remain/);
  releaseSecond();
  const unlock = reserveForOfflineMaintenance(root);
  assert.throws(() => reserveForOfflineMaintenance(root), { code: 'EEXIST' });
  assert.throws(() => registerDataWriter(root), /reserved/);
  assert.deepEqual(fs.readdirSync(root), [OFFLINE_NAME]);
  unlock();
  assert.deepEqual(fs.readdirSync(root), []);
});

test('an alias cannot bypass a reservation and the fence is excluded from restores', (t) => {
  const parent = fixture(t);
  const root = path.join(parent, 'data');
  const alias = path.join(parent, 'alias');
  fs.mkdirSync(root);
  fs.symlinkSync(root, alias, 'dir');
  const unlock = reserveForOfflineMaintenance(root);
  assert.throws(() => registerDataWriter(alias), /reserved/);
  assert.equal(isRestoreBookkeeping(OFFLINE_NAME, true), true);
  assert.equal(isRestoreBookkeeping(WRITER_PREFIX + 'unrecognized', true), true);
  unlock();
});

test('real gateway and exchange engine launches refuse before loading application modules', (t) => {
  const root = fixture(t);
  const unlock = reserveForOfflineMaintenance(root);
  for (const entry of ['server.js', 'engines/exchange-engine.js']) {
    const child = spawnSync(process.execPath, [path.join(__dirname, '..', entry)], {
      env: { ...process.env, CRITICAL_MASS_DATA_DIR: root }, encoding: 'utf8', timeout: 5_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /Offline maintenance has reserved the data directory/);
  }
  assert.deepEqual(fs.readdirSync(root), [OFFLINE_NAME]);
  unlock();
});

test('clean process exit removes the registration; forced death never guesses an owner is gone', async (t) => {
  const root = fixture(t);
  const env = { ...process.env, CRITICAL_MASS_DATA_DIR: root };
  const modulePath = require.resolve('../src/data-writer-fence');
  const register = `require(${JSON.stringify(modulePath)}).holdDataWriterUntilExit()`;
  const normal = spawnSync(process.execPath, ['-e', register], { env, encoding: 'utf8', timeout: 5_000 });
  assert.ifError(normal.error);
  assert.equal(normal.status, 0, normal.stderr);
  assert.deepEqual(fs.readdirSync(root), []);

  const processHandle = spawn(process.execPath, ['-e', `${register}; console.log('ready'); setInterval(() => {}, 1000)`], { env });
  t.after(() => processHandle.kill('SIGKILL'));
  const done = once(processHandle, 'exit');
  const ready = await Promise.race([once(processHandle.stdout, 'data').then(([buf]) => String(buf)), done.then(() => 'exited')]);
  assert.match(ready, /^ready/);
  assert.throws(() => reserveForOfflineMaintenance(root), /registrations remain/);
  processHandle.kill('SIGKILL');
  await done;
  assert.throws(() => reserveForOfflineMaintenance(root), /registrations remain/);
});
