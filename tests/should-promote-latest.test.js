const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts/should-promote-latest.sh');
const promote = (tag, existing) => execFileSync('bash', [script, tag], {
  input: existing.join('\n') + '\n',
  env: { PATH: process.env.PATH },
}).toString().trim();

test('latest is promoted only when the released version is the highest stable tag', () => {
  for (const [tag, existing, expected] of [
    ['v2.20.0', ['v2.19.2', 'v2.9.0', 'v1.0.0'], 'true'], ['v2.19.2', ['v2.20.0', 'v2.19.1'], 'false'],
    ['v2.9.0', ['v2.10.0'], 'false'], ['v2.10.0', ['v2.9.0'], 'true'],
    ['v1.0.0', [], 'true'], ['v1.0.0', ['v1.0.0'], 'true'], ['v2.20.0-rc.1', ['v2.19.2'], 'false'],
    ['v2.20.0', ['v2.20.0', 'v2.19.2', 'v2.21.0-rc.1', 'nightly'], 'true'],
  ]) assert.equal(promote(tag, existing), expected, `${tag} against ${existing}`);
  // Exceed the stdin pipe buffer so an early exit cannot appear to succeed.
  assert.equal(promote('v2.20.0-rc.1', Array(250_000).fill('v2.19.2')), 'false');
});
