const { afterEach, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture({ enabled = false, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dca-removal-'));
  scratch.push(dir);
  const write = (relative, content) => {
    const file = join(dir, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  write('config.json', { global: { simpleDcaEnabled: enabled } });
  for (const [relative, content] of Object.entries(files)) write(relative, content);
  const before = readdirSync(dir, { recursive: true }).sort();
  const bytes = () => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
  const contents = bytes();
  const result = spawnSync(process.execPath, [join(__dirname, '../scripts/check-dca-removal.js')], {
    env: { ...process.env, CRITICAL_MASS_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before);
  assert.deepEqual(bytes(), contents);
  return result;
}

it('allows a locally clean, already converted installation, but still requires exchange verification', () => {
  const result = fixture({ files: { 'coinbase/BTC-USDC/state.json': { orders: [{ status: 'migrated_to_regime' }] } } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No local Simple DCA blockers found/);
  assert.match(result.stdout, /does not verify exchange orders or balances/);
});

it('surfaces enabled config, unconfigured pair exposure, old state, and failed conversion without exposing order IDs', () => {
  const result = fixture({ enabled: true, files: {
    'coinbase/OLD-USD/state.json': { orders: [{ status: 'pending', orderId: 'sensitive-exchange-id' }] },
    'gemini/ETH-USD/.dca-import-journal.json': {},
    'cryptocom/OLD-USD/state.json.corrupt-100': 'invalid',
    'cryptocom/OLD-USD/placement-intents.json': { intents: [{ id: 'private-id', status: 'dispatching' }] },
    'state.json': { orders: [], pendingDcaBuy: {} },
  } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Simple DCA is not disabled/);
  assert.match(result.stdout, /coinbase\/OLD-USD.*1 locally tracked sell/);
  assert.match(result.stdout, /legacy data root.*1 buy/);
  assert.match(result.stdout, /gemini\/ETH-USD.*interrupted/);
  assert.match(result.stdout, /cryptocom\/OLD-USD.*quarantined/);
  assert.match(result.stdout, /cryptocom\/OLD-USD.*1 outstanding placement intent/);
  assert.doesNotMatch(result.stdout, /sensitive-exchange-id|private-id/);
});

it('fails closed on unknown order status or malformed state', () => {
  const result = fixture({ files: {
    'coinbase/BTC-USDC/state.json': { orders: [{ status: 'unexpected' }] },
    'gemini/old-pair/state.json': '{ invalid',
  } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /BTC-USDC.*unreadable or invalid/);
  assert.match(result.stdout, /old-pair.*unreadable or invalid/);
});
