// @ts-check
/**
 * Synthetic data directories for an install that still holds Simple DCA
 * records, in the two generations an operator can upgrade from:
 *
 * - `v3.2.0`: the complete data/config.json (`configFormat: 2`) and current
 *   Simple DCA state field names.
 * - `v3.1.0-or-older`: the sparse data/config.json override v3.1.0 wrote (no
 *   format key, plus its recorded base snapshot), the pre-rename
 *   `daysToSpread` fund key and pre-rename state.json fields. Older layouts are
 *   refused at startup and bridged through v3.1.0, so v3.1.0-era files are the
 *   oldest the current code reads.
 *
 * Both use the per-fund layout (`<data>/<exchange>/<pair>/`). Every id and
 * amount is made up.
 */
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { dirname, join, relative } = require('node:path');

const GENERATIONS = Object.freeze(['v3.2.0', 'v3.1.0-or-older']);

const CREATED = '2026-01-05T08:00:00.000Z';
const CREATED_MS = Date.parse(CREATED);

// Pre-rename key names, built by concatenation the way migrateState reads
// them, so refactor tooling cannot rename them.
const old = (prefix, suffix) => prefix + suffix;

/**
 * One Simple DCA order record in the field names of the given generation.
 * @param {string} generation
 * @param {Record<string, any>} fields
 */
const order = (generation, { buyQuantity, sellQuantity, holdbackAsset, ...fields }) => {
  const legacy = generation !== 'v3.2.0';
  return {
    buyPrice: 100000,
    buyUSDC: 100,
    buyFees: 0.5,
    buyRebates: 0,
    buyNetFees: 0.5,
    buyCostBasis: 100.5,
    sellPrice: 110000,
    createdAt: CREATED,
    ...fields,
    [legacy ? old('buyQuantity', 'BTC') : 'buyQuantity']: buyQuantity,
    [legacy ? old('sellQuantity', 'BTC') : 'sellQuantity']: sellQuantity,
    [legacy ? old('holdback', 'BTC') : 'holdbackAsset']: holdbackAsset,
  };
};

/** @param {string} generation */
const coinbaseState = (generation) => {
  const legacy = generation !== 'v3.2.0';
  const quantities = { buyQuantity: 0.001, sellQuantity: 0.0009, holdbackAsset: 0.0001 };
  return {
    initialAllocation: 1000,
    totalAllocated: 700,
    usdcFundSize: 300,
    totalFees: 3.5,
    totalRebates: 0,
    netFees: 3.5,
    ...(legacy
      ? { totalDaysRun: 7, lastRunDate: '2026-01-11', [old('btc', 'Reserves')]: 0.0003, [old('outstandingOrders', 'BTC')]: 0.0009 }
      : { totalIntervalsRun: 7, lastRunId: '4hour-2026-01-11-08', lastRunTimestamp: CREATED_MS, assetReserves: 0.0003, outstandingOrdersAsset: 0.0009, outstandingOrdersUSDC: 0 }),
    orders: [
      order(generation, { ...quantities, status: 'pending', orderId: 'fixture-sell-1', buyOrderId: 'fixture-buy-1' }),
      order(generation, { ...quantities, status: 'awaiting_sell', orderId: null, sellPrice: null, buyOrderId: 'fixture-buy-2' }),
      order(generation, { ...quantities, status: 'sell_failed', orderId: null, sellPrice: null, buyOrderId: 'fixture-buy-3', sellFailedReason: 'fixture rejection', sellFailedAt: CREATED }),
      order(generation, { ...quantities, status: 'filled', orderId: 'fixture-sell-4', buyOrderId: 'fixture-buy-4', filledAt: CREATED, actualFillValue: 99, netProceeds: 98.5 }),
      order(generation, { ...quantities, status: 'consolidated', orderId: 'fixture-sell-5', buyOrderId: 'fixture-buy-5', isConsolidated: true }),
      order(generation, { ...quantities, status: 'migrated_to_regime', orderId: 'fixture-sell-6', buyOrderId: 'fixture-buy-6' }),
      order(generation, { ...quantities, status: 'pending', orderId: 'fixture-sell-7', buyOrderId: 'fixture-buy-7', consolidatedInto: 'fixture-sell-5', consolidatedAt: CREATED }),
    ],
  };
};

/** @param {string} generation */
const geminiState = (generation) => {
  const legacy = generation !== 'v3.2.0';
  return {
    initialAllocation: 500,
    totalAllocated: 30,
    usdcFundSize: 470,
    totalFees: 0.3,
    totalRebates: 0,
    netFees: 0.3,
    ...(legacy
      ? { totalDaysRun: 2, lastRunDate: '2026-01-06', [old('btc', 'Reserves')]: 0, [old('outstandingOrders', 'BTC')]: 0.01, [old('fibCumulative', 'BTC')]: 0.01 }
      : { totalIntervalsRun: 2, lastRunId: 'daily-2026-01-06', lastRunTimestamp: CREATED_MS, assetReserves: 0, outstandingOrdersAsset: 0.01, outstandingOrdersUSDC: 0, fibCumulativeAsset: 0.01 }),
    orders: [],
    fibPosition: 2,
    fibCycleStartTime: CREATED_MS,
    fibCumulativeCost: 30,
    fibActiveSellOrderId: 'fixture-fib-sell-1',
    pendingDcaBuy: {
      orderId: 'fixture-pending-buy-1',
      clientOrderId: 'fixture-pending-client-1',
      requestedUsdc: 20,
      runId: 'daily-2026-01-07',
      acceptedAt: CREATED_MS,
      statusChecks: 1,
      lastError: null,
    },
  };
};

const placementIntents = () => ({
  version: 1,
  intents: [
    {
      id: 'fixture-intent-1',
      instanceId: 'fixture-old-process',
      status: 'unresolved',
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      productId: 'BTC-USDC',
      action: 'dca_sell_retry',
      side: 'sell',
      price: 110000,
      size: 0.0009,
      clientOrderId: 'fixture-client-1',
      reason: 'fixture: outcome unknown',
      dcaSellCoverage: { buyOrderIds: ['fixture-buy-3'] },
      createdAt: CREATED_MS,
      updatedAt: CREATED_MS,
    },
    {
      id: 'fixture-intent-2',
      instanceId: 'fixture-old-process',
      status: 'dispatching',
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      productId: 'BTC-USDC',
      action: 'dca_buy',
      side: 'buy',
      sizeUsdc: 100,
      clientOrderId: 'fixture-client-2',
      reason: null,
      createdAt: CREATED_MS,
      updatedAt: CREATED_MS,
    },
  ],
});

const TRANSACTIONS_HEADER = ['Timestamp', 'Date', 'Type', 'Price', 'BTC Amount', 'USDC Amount', 'Fees', 'Rebates', 'Net Fees', 'Order ID',
  'Fund Size', 'BTC Reserves', 'Outstanding USDC', 'Outstanding BTC', 'Total Fees', 'Total Rebates'];
const transactions = () => [
  TRANSACTIONS_HEADER,
  [CREATED, '2026-01-05', 'BUY', '100000', '0.001', '-100', '0.5', '0', '0.5', 'fixture-buy-1', '900', '0', '0', '0', '0.5', '0'],
  [CREATED, '2026-01-05', 'SELL_ORDER', '110000', '-0.0009', '99', '0', '0', '0', 'fixture-sell-1', '900', '0.0001', '0', '0.0009', '0.5', '0'],
].map((row) => row.join('\t')).join('\n') + '\n';

/** Every Simple DCA key a fund carries, as the operator set them. */
const coinbaseFund = (generation) => ({
  productId: 'BTC-USDC',
  enabled: true,
  dryRun: false,
  totalAllocation: 1000,
  ...(generation === 'v3.2.0' ? { intervalsToSpread: 20 } : { daysToSpread: 20 }),
  intervalType: '4hour',
  sellMarkupPercent: 10,
  holdbackPercent: 10,
  maxBuyPrice: 200000,
  dcaStrategy: 'fixed',
  fibBaseAmount: 10,
  consolidateAfterOrders: 25,
  consolidateInterval: 'weekly',
});

const geminiFund = () => ({
  productId: 'ETHUSD',
  enabled: true,
  dryRun: false,
  totalAllocation: 500,
  intervalsToSpread: 25,
  intervalType: 'daily',
  sellMarkupPercent: 8,
  holdbackPercent: 5,
  maxBuyPrice: 10000,
  dcaStrategy: 'fibonacci',
  fibBaseAmount: 10,
});

const cryptocomFund = () => ({
  productId: 'CRO_USD',
  enabled: true,
  dryRun: true,
  dcaStrategy: 'regime',
  regime: { depositedCapital: 1000, maxUsdcDeployed: 1000 },
});

/** @param {string} generation */
const config = (generation) => {
  const funds = {
    exchanges: {
      coinbase: { pairs: { 'BTC-USDC': coinbaseFund(generation) } },
      gemini: { pairs: { ETHUSD: geminiFund() } },
      cryptocom: { pairs: { CRO_USD: cryptocomFund() } },
    },
  };
  // v3.2.0 writes the complete configuration. v3.1.0 wrote only what differed
  // from its base, which it recorded in config-base.snapshot.json.
  return generation === 'v3.2.0'
    ? { configFormat: 2, global: { schedulerInterval: 30000, simpleDcaEnabled: true }, ...funds }
    : { global: { simpleDcaEnabled: true }, ...funds };
};

const legacyBaseSnapshot = () => ({
  exchanges: {
    coinbase: { enabled: false, dryRun: true, productId: 'BTC-USDC', totalAllocation: 10000, intervalsToSpread: 60, intervalType: 'daily' },
    gemini: { enabled: false, dryRun: true, productId: 'BTCUSD', totalAllocation: 5000, intervalsToSpread: 50, intervalType: 'daily' },
    cryptocom: { enabled: false, dryRun: true, productId: 'CRO_USD', totalAllocation: 5000, intervalsToSpread: 100, intervalType: '4hour' },
  },
  global: { schedulerInterval: 30000 },
});

const regimeOnlyState = () => ({
  position: {
    celestialBodies: [],
    totalAsset: 0,
    totalCostBasis: 0,
    realizedPnL: 0,
    realizedAssetPnL: 0,
    lifecycle: 'active',
  },
  regime: { current: 'NORMAL' },
});

/**
 * Write one generation's complete data directory into `dataDir`.
 * @param {string} dataDir
 * @param {string} generation - One of GENERATIONS
 */
const writeLegacyDcaFixture = (dataDir, generation) => {
  if (!GENERATIONS.includes(generation)) throw new Error(`Unknown fixture generation: ${generation}`);
  const write = (path, content) => {
    const file = join(dataDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  };
  write('config.json', config(generation));
  if (generation !== 'v3.2.0') write('config-base.snapshot.json', legacyBaseSnapshot());
  write('coinbase/BTC-USDC/state.json', coinbaseState(generation));
  write('coinbase/BTC-USDC/placement-intents.json', placementIntents());
  write('coinbase/BTC-USDC/transactions.tsv', transactions());
  write('gemini/ETHUSD/state.json', geminiState(generation));
  write('cryptocom/CRO_USD/regime-state.json', regimeOnlyState());
};

/**
 * Hash every file under `dir`, and list every directory, keyed by relative path.
 * @param {string} dir
 * @returns {Record<string, string>}
 */
const hashTree = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .map((entry) => {
    const path = join(entry.parentPath, entry.name);
    const key = relative(dir, path);
    if (entry.isDirectory()) return [key, 'dir'];
    return [key, createHash('sha256').update(readFileSync(path)).digest('hex')];
  })
  .sort(([a], [b]) => a.localeCompare(b)));

module.exports = { GENERATIONS, writeLegacyDcaFixture, hashTree };
