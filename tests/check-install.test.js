const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const scripts = path.resolve(__dirname, '../scripts');
const skip = 'CRITICAL_MASS_SKIP_INSTALL_CHECK';

function writeJson(dir, file, value) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value));
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJson(root, 'package.json', {
    dependencies: { '@fixture/runtime': '^2.0.0' },
    devDependencies: { typescript: '7.0.2' },
  });
  writeJson(root, 'package-lock.json', {
    lockfileVersion: 3,
    packages: {
      'node_modules/@fixture/runtime': { version: '2.1.0' },
      'node_modules/typescript': { version: '7.0.2' },
    },
  });
  writeJson(root, 'node_modules/@fixture/runtime/package.json', { version: '1.0.0' });
  return root;
}

function run(entry, args, skipValue = '') {
  return spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    env: { ...process.env, [skip]: skipValue },
  });
}

const checker = path.join(scripts, 'check-install.js');
const expected = [
  'Installed dependencies do not match package-lock.json:',
  '  @fixture/runtime: 1.0.0 installed (lockfile 2.1.0)',
  '  typescript: not installed (lockfile 7.0.2)',
  'Run: npm ci && npm ci --prefix admin',
  '',
].join('\n');

test('reports all direct dependency mismatches, including through a linked install', t => {
  const root = fixture(t);
  const modules = path.join(root, 'node_modules');
  const linked = path.join(root, 'shared-install');
  const local = run(checker, [root]);
  assert.equal(local.status, 1);
  assert.equal(local.stdout, '');
  assert.equal(local.stderr, expected);

  fs.renameSync(modules, linked);
  fs.symlinkSync(linked, modules, 'junction');
  const result = run(checker, [root]);
  assert.equal(result.status, local.status);
  assert.equal(result.stdout, local.stdout);
  assert.equal(result.stderr, local.stderr);
});

test('a matching install and the skip variable both pass silently', t => {
  const root = fixture(t);
  const skipped = run(checker, [root], '1');
  assert.equal(skipped.status, 0);
  assert.equal(skipped.stdout + skipped.stderr, '');

  writeJson(root, 'node_modules/@fixture/runtime/package.json', { version: '2.1.0' });
  writeJson(root, 'node_modules/typescript/package.json', { version: '7.0.2' });
  const result = run(checker, [root]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout + result.stderr, '');
});

test('the typecheck entry point reports missing TypeScript before resolving it', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const file of ['typecheck.js', 'check-install.js']) {
    fs.copyFileSync(path.join(scripts, file), path.join(root, 'scripts', file));
  }
  const result = run(path.join(root, 'scripts/typecheck.js'), []);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, expected);
});
