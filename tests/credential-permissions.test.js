// @ts-check
const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tightenCredentialFileModes } = require('../src/gateway/gateway-app');
const exchanges = require('../src/config/exchanges');

describe('credential file permissions', () => {
  it('tightens existing credentials and skips missing files', (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-modes-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const names = [...exchanges.map(({ name }) => `${name}-keys.json`), 'providers.json', 'operator-auth.json', 'config.json'];
    for (const name of names.filter((name) => name !== 'providers.json')) {
      fs.writeFileSync(path.join(dataDir, name), '{}', { mode: 0o644 });
    }
    tightenCredentialFileModes(dataDir);
    for (const name of names.filter((name) => name !== 'providers.json')) {
      assert.equal(fs.statSync(path.join(dataDir, name)).mode & 0o777, 0o600, `${name} mode`);
    }
    assert.equal(fs.existsSync(path.join(dataDir, 'providers.json')), false);
  });

  it('continues startup when chmod is unsupported', (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-chmod-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dataDir, 'coinbase-keys.json'), '{}', { mode: 0o644 });
    const chmod = mock.method(fs, 'chmodSync', (file) => {
      if (file === path.join(dataDir, 'coinbase-keys.json')) throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
    });
    assert.doesNotThrow(() => tightenCredentialFileModes(dataDir));
    assert.equal(chmod.mock.callCount(), 1);
  });
});
