const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts/docker-smoke-all.sh');
const names = ['seed', 'boot', 'storage', 'stop-order'];
const launch = (failing) => execFileSync('bash', ['-c', 'npm() { echo "ran $2"; [[ $2 != "$FAILING" ]]; }; source "$0"', script], {
  env: { PATH: process.env.PATH, FAILING: failing },
  stdio: 'pipe',
});

test('the smoke launcher reports every result and fails when any one smoke test fails', () => {
  launch('');
  for (const failing of names) {
    assert.throws(() => launch(`test:docker-${failing}`), (error) => error.status === 1
      && names.every((name) => error.stdout.includes(`Docker ${name} smoke test (exit ${name === failing ? 1 : 0})`)
        && error.stdout.includes(`ran test:docker-${name}\n`)), failing);
  }
});
