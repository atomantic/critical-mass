const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { WRITER_PREFIX, OFFLINE_NAME, EVIDENCE_NAME, registerConfiguredDataWriter, reserveForOfflineMaintenance } = require('../src/data-writer-fence');
const { isRestoreBookkeeping } = require('../src/restore-apply');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-writer-fence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, EVIDENCE_NAME));
  return root;
}

test('ordinary startup does not publish a marker and cannot authorize a reservation', (t) => {
  const root = fixture(t);
  fs.rmdirSync(path.join(root, EVIDENCE_NAME));
  assert.equal(registerConfiguredDataWriter(root), undefined);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.throws(() => reserveForOfflineMaintenance(root), /evidence is not enabled/);
});

test('independent writer registrations both exclude offline maintenance', (t) => {
  const root = fixture(t);
  const releaseFirst = registerConfiguredDataWriter(root);
  const releaseSecond = registerConfiguredDataWriter(root);
  assert.throws(() => reserveForOfflineMaintenance(root), /registrations remain/);
  releaseFirst();
  releaseFirst();
  assert.throws(() => reserveForOfflineMaintenance(root), /registrations remain/);
  releaseSecond();
  const unlock = reserveForOfflineMaintenance(root);
  assert.throws(() => reserveForOfflineMaintenance(root), { code: 'EEXIST' });
  assert.throws(() => registerConfiguredDataWriter(root), /reserved/);
  assert.deepEqual(fs.readdirSync(root), [EVIDENCE_NAME, OFFLINE_NAME]);
  unlock();
  assert.deepEqual(fs.readdirSync(root), [EVIDENCE_NAME]);
});

test('an alias cannot bypass a reservation and the fence is excluded from restores', (t) => {
  const parent = fixture(t);
  const root = path.join(parent, 'data');
  const alias = path.join(parent, 'alias');
  fs.mkdirSync(path.join(root, EVIDENCE_NAME), { recursive: true });
  fs.symlinkSync(root, alias, 'dir');
  const unlock = reserveForOfflineMaintenance(root);
  assert.throws(() => registerConfiguredDataWriter(alias), /reserved/);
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
  assert.deepEqual(fs.readdirSync(root), [EVIDENCE_NAME, OFFLINE_NAME]);
  unlock();
});

test('graceful signal shutdown removes the registration; forced death retains it', { timeout: 5000 }, async (t) => {
  const root = fixture(t);
  const env = { ...process.env, CRITICAL_MASS_DATA_DIR: root };
  const modulePath = require.resolve('../src/data-writer-fence');
  const register = `require(${JSON.stringify(modulePath)}).holdDataWriterUntilExit()`;
  const graceful = spawn(process.execPath, ['-e', `${register}; process.once('SIGTERM', () => process.exit(0)); console.log('ready'); setInterval(() => {}, 1000)`], { env });
  t.after(() => graceful.kill('SIGKILL'));
  const gracefulDone = once(graceful, 'exit');
  const readyGraceful = await Promise.race([once(graceful.stdout, 'data').then(([buf]) => String(buf)), gracefulDone.then(() => 'exited')]);
  assert.match(readyGraceful, /^ready/);
  assert.throws(() => reserveForOfflineMaintenance(root), /registrations remain/);
  graceful.kill('SIGTERM');
  assert.deepEqual(await gracefulDone, [0, null]);
  assert.deepEqual(fs.readdirSync(root), [EVIDENCE_NAME]);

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
