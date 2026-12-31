const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const repoRoot = path.resolve(__dirname, '..');
const hookDir = path.join(repoRoot, '.githooks');

// Drop inherited GIT_* so git inside the temp repo can never act on this checkout.
function cleanEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return { ...env, ...extra };
}

function git(cwd, args, env) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function write(root, file, content = 'x\n') {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

// Commits `files` first, then points core.hooksPath at the real hook and runs `change`
// inside a commit. Returns the lines the stub npm recorded (one per npm call).
function runHookFor(t, files, change) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-commit-hook-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stubDir = path.join(root, '.stub-bin');
  const log = path.join(root, '.npm-calls.log');
  fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, 'npm'), `#!/bin/sh\necho "$*" >> "$NPM_STUB_LOG"\n`, { mode: 0o755 });

  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  // Empty global config and no system config, so a user's core.hooksPath cannot leak into the fixture.
  const emptyConfig = path.join(root, '.empty-gitconfig');
  fs.writeFileSync(emptyConfig, '');
  const env = cleanEnv({
    PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
    NPM_STUB_LOG: log,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  });
  git(repo, ['init', '-q'], env);
  git(repo, ['config', 'user.name', 'Hook Test'], env);
  git(repo, ['config', 'user.email', 'hook-test@example.invalid'], env);
  git(repo, ['config', 'commit.gpgsign', 'false'], env);
  for (const file of Object.keys(files)) write(repo, file, files[file]);
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);

  git(repo, ['config', 'core.hooksPath', hookDir], env);
  change(repo, env);
  git(repo, ['commit', '-q', '-m', 'change'], env);

  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

test('test:browser-smoke checks installed admin deps before running the smoke script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    pkg.scripts['test:browser-smoke'],
    'node scripts/check-install.js admin && node scripts/admin-react19-browser-smoke.js',
  );
});

test('pre-commit runs typecheck when a .js file is deleted', (t) => {
  const calls = runHookFor(t, { 'scripts/old-helper.js': 'module.exports = 1;\n' }, (repo, env) => {
    git(repo, ['rm', '-q', 'scripts/old-helper.js'], env);
  });
  assert.deepEqual(calls, ['run typecheck']);
});

test('pre-commit runs lint:admin when a file under admin/ is deleted', (t) => {
  const calls = runHookFor(t, { 'admin/notes.txt': 'scratch\n' }, (repo, env) => {
    git(repo, ['rm', '-q', 'admin/notes.txt'], env);
  });
  assert.deepEqual(calls, ['run lint:admin']);
});

test('pre-commit runs no checks when an unrelated .md file is deleted', (t) => {
  const calls = runHookFor(t, { 'docs/old-notes.md': '# notes\n' }, (repo, env) => {
    git(repo, ['rm', '-q', 'docs/old-notes.md'], env);
  });
  assert.deepEqual(calls, []);
});

test('pre-commit checks both old paths when a .js file is renamed out of admin/ to a .md name', (t) => {
  const calls = runHookFor(t, { 'admin/src/helper.js': 'export const a = 1;\n' }, (repo, env) => {
    fs.mkdirSync(path.join(repo, 'docs'));
    git(repo, ['mv', 'admin/src/helper.js', 'docs/helper.md'], env);
  });
  assert.deepEqual(calls, ['run typecheck', 'run lint:admin']);
});
