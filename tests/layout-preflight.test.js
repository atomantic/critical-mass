// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectLegacyLayout, guardCurrentLayout } = require('../src/config/layout-preflight');
const { EXIT_STARTUP_REFUSED } = require('../src/config/layout-preflight');

const fixture = (t) => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-layout-floor-'));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  return {
    appRoot,
    dataDir: path.join(appRoot, 'data'),
    write(rel, contents = '{"fixture":true}') {
      const file = path.join(appRoot, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
      return file;
    },
  };
};

it('allows a fresh or v3.1.0-migrated install without writing to disk', (t) => {
  const f = fixture(t);
  assert.deepEqual(inspectLegacyLayout(f), []);
  assert.equal(fs.existsSync(f.dataDir), false);
  for (const rel of [
    'keys.json.migrated', 'legacy-backups/dry-run-state.json',
    'data/state.json.backup', 'data/coinbase/transactions.tsv.backup',
    'data/coinbase/btc-price-cache-1h.json', 'data/coinbase-keys.json',
    'data/coinbase/BTC-USDC/state.json', 'data/coinbase/BTC-USDC/transactions.tsv',
    'data/gemini/BTCUSD/dry-run-state.json',
  ]) f.write(rel);
  assert.deepEqual(inspectLegacyLayout(f), []);
});

it('blocks mixed generations and named legacy artifacts without changing files', (t) => {
  const f = fixture(t);
  const rels = [
    'keys.json', 'dry-run-state.json', 'data/state.json', 'data/btc-price-cache-1h.json',
    'data/coinbase/placement-intents.json', 'data/gemini/fill-ledger.json',
    'data/cryptocom/transactions.tsv',
  ];
  const oldPaths = rels.map((rel) => f.write(rel, rel));
  const current = f.write('data/coinbase/BTC-USDC/placement-intents.json', 'current');
  const messages = [];
  const exits = [];
  assert.equal(guardCurrentLayout({
    ...f,
    processLabel: 'fixture gateway',
    logger: { error: (message, detail) => messages.push({ message, detail }) },
    exit: (status) => exits.push(status),
  }), false);
  assert.deepEqual(exits, [78]);
  assert.equal(EXIT_STARTUP_REFUSED, 78);
  assert.match(messages[0].message, /fixture gateway.*v3\.1\.0.*UPGRADE\.md/);
  assert.deepEqual(messages[0].detail.legacyPaths, [...oldPaths].sort());
  oldPaths.forEach((file, i) => assert.equal(fs.readFileSync(file, 'utf8'), rels[i]));
  assert.equal(fs.readFileSync(current, 'utf8'), 'current');
});

it('does not mistake an unreadable layout for a fresh install', (t) => {
  const f = fixture(t);
  f.write('data/gemini');
  const errors = [];
  const exits = [];
  assert.equal(guardCurrentLayout({
    ...f,
    processLabel: 'fixture engine',
    logger: { error: (message) => errors.push(message) },
    exit: (status) => exits.push(status),
  }), false);
  assert.deepEqual(exits, [EXIT_STARTUP_REFUSED]);
  assert.match(errors[0], /could not inspect the data layout/);
});
