#!/usr/bin/env node
// Offline check for unconverted Simple DCA state (removed in v3.3.0). Never starts services or queries exchanges.
const { lstatSync, readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
if (require.main === module) require('../src/runtime-env').loadRuntimeEnv();
const { DATA_DIR } = require('../src/config/paths');
const { getConfiguredFunds, getGlobalConfig } = require('../src/config/config-utils');
const { inspectDcaState, stateFilePath } = require('../src/dca-legacy/dca-deprecation');
const { JOURNAL_FILENAME } = require('../src/dca-legacy/dca-conversion-transaction');
const { getSupportedExchanges } = require('../src/adapters');
const { PLACEMENT_INTENTS_FILENAME, parsePlacementIntentsDocument, assertPlacementIntentRows } = require('../src/storage/placement-intent-document');
const { fundLabel } = require('../src/shared-utils');

function entries(dir, optional) {
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error('Unexpected data directory type');
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (optional && error.code === 'ENOENT') return [];
    throw error;
  }
}

function check({ print = console.log } = {}) {
  const sources = new Map();
  const holds = [];
  const exchangeNames = new Set(getSupportedExchanges());
  for (const { exchange, pair } of getConfiguredFunds()) {
    exchangeNames.add(exchange);
    const file = stateFilePath(exchange, pair);
    sources.set(file, { file, label: fundLabel(exchange, pair) });
  }

  function scan(dir, label, depth, optional = false) {
    for (const entry of entries(dir, optional)) {
      const file = join(dir, entry.name);
      if (entry.name === JOURNAL_FILENAME || entry.name.startsWith('state.json.corrupt-')) {
        holds.push(`[${label}] Resolve an interrupted DCA conversion or quarantined state before upgrading.`);
      } else if (entry.name === PLACEMENT_INTENTS_FILENAME) {
        try {
          if (!entry.isFile()) throw new Error('Not a regular file');
          const intents = assertPlacementIntentRows(parsePlacementIntentsDocument(readFileSync(file, 'utf8'), file), file);
          if (intents.length) holds.push(`[${label}] ${intents.length} outstanding placement intent(s). Reconcile these before upgrading.`);
        } catch {
          holds.push(`[${label}] Placement intents are unreadable or invalid. Resolve them before upgrading.`);
        }
      } else if (entry.name === 'state.json') {
        if (!entry.isFile()) holds.push(`[${label}] DCA state is not a regular file; inspect it before upgrading.`);
        else if (!sources.has(file)) sources.set(file, { label, file });
      } else if (depth === 1 && !entry.name.startsWith('.')) {
        if (entry.isDirectory()) scan(file, `${label}/${entry.name}`, 2);
        if (entry.isSymbolicLink()) holds.push(`[${label}/${entry.name}] Linked data requires manual inspection before upgrading.`);
      }
    }
  }

  // Also find pre-namespace state and residue for funds no longer in config.
  scan(DATA_DIR, 'legacy data root', 0);
  for (const exchange of exchangeNames) {
    const directory = join(DATA_DIR, exchange);
    scan(directory, exchange, 1, true);
  }
  if (getGlobalConfig().simpleDcaEnabled !== false) {
    holds.push('Simple DCA is not disabled. After winding down or converting the affected funds, set global.simpleDcaEnabled to false.');
  }
  for (const item of inspectDcaState([...sources.values()])) {
    holds.push(!('legacyCount' in item)
      ? `[${item.label}] DCA state is unreadable or invalid. Repair it before upgrading.`
      : `[${item.label}] ${item.legacyCount} unconverted order record(s), ${item.sellCount} locally tracked sell(s), ${item.pendingBuy} buy(s) awaiting recovery.`);
  }
  for (const hold of holds) print(hold);
  print(holds.length ? 'Not ready locally. Review Convert DCA and resolve the above before upgrading.' : 'No local Simple DCA blockers found.');
  print('This does not verify exchange orders or balances. Confirm both on every affected exchange separately.');
  return holds.length ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = check();
  } catch {
    console.error('Could not check the local config or data directory. Check access and file integrity before upgrading.');
    process.exitCode = 1;
  }
}
module.exports = { check };
