require('./src/runtime-env').loadRuntimeEnv();

const { runIntervalCycle, checkStatus } = require('./src/dca-engine');
const { log } = require('./src/logger');
const { getAdapter } = require('./src/adapters');
const { getExchangeConfig, getConfiguredExchanges, getBaseCurrency, getQuoteCurrency, getGlobalConfig } = require('./src/config-utils');
const { guardCurrentLayout } = require('./src/layout-preflight');
const { guardIncompleteRestore } = require('./src/restore-apply');
const { checkGatewayStopped, claimGatewayListeners } = require('./src/engine-liveness');

/**
 * Parse command line arguments
 * @returns {{command: string, exchange: string, flags: Object}}
 */
const parseArgs = () => {
  const args = process.argv.slice(2);
  const result = {
    command: 'run',
    exchange: 'coinbase',
    flags: {},
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--exchange' || arg === '-e') {
      result.exchange = args[++i] || 'coinbase';
    } else if (arg.startsWith('--exchange=')) {
      result.exchange = arg.split('=')[1];
    } else if (arg.startsWith('-')) {
      const key = arg.replace(/^-+/, '');
      result.flags[key] = true;
    } else if (!result.command || result.command === 'run') {
      result.command = arg;
    }
  }

  return result;
};

let releaseGatewayClaim = async () => {};

/**
 * Main entry point
 */
const main = async () => {
  const { command, exchange, flags } = parseArgs();

  log('INFO', `Starting Critical Mass (command: ${command}, exchange: ${exchange})`);

  // `run` and `status` save the fund's state.json. The gateway owns those
  // writes while it is up (a process-local per-fund lock, the Simple DCA gate,
  // restore recovery at boot), so the CLI stands in for it only while it is
  // down, and holds its listen addresses so it cannot start mid-command.
  if (command === 'run' || command === 'status') {
    require('./src/data-writer-fence').holdDataWriterUntilExit();
    const gateway = await checkGatewayStopped();
    if (!gateway.safe) {
      console.log(`Refusing to ${command}: ${gateway.reason}. Use the dashboard, or stop the stack first (npm run pm2:stop).`);
      process.exit(1);
      return;
    }
    const claim = await claimGatewayListeners();
    if (!claim.claimed) {
      console.log(`Refusing to ${command}: ${claim.reason}.`);
      process.exit(1);
      return;
    }
    releaseGatewayClaim = claim.release;
    const recovery = guardIncompleteRestore({
      processLabel: 'CLI',
      logger: {
        info: (message, data) => log('INFO', message, data),
        warn: (message, data) => log('WARN', message, data),
        error: (message, data) => log('ERROR', message, data),
      },
    });
    if (recovery.blocked) return;
  }

  // Mutating commands first recover any interrupted restore while holding the
  // gateway claim. Read-only commands never perform recovery.
  if (!guardCurrentLayout({
    processLabel: 'CLI',
    logger: { error: (message, data) => log('ERROR', message, data) },
  })) return;

  // Validate exchange
  const configuredExchanges = getConfiguredExchanges();
  if (!configuredExchanges.includes(exchange)) {
    console.log(`Error: Unknown exchange '${exchange}'`);
    console.log(`Configured exchanges: ${configuredExchanges.join(', ')}`);
    process.exit(1);
    return;
  }

  if (command === 'run' && !getGlobalConfig().simpleDcaEnabled) {
    console.log('Simple DCA is disabled. Use Regime engine.');
    process.exit(1);
    return;
  }

  if (command === 'status') {
    // Check status only
    const status = await checkStatus(exchange);
    const baseCurrency = getBaseCurrency(status.config.productId);
    const quoteCurrency = getQuoteCurrency(status.config.productId);
    console.log(`\n=== Critical Mass Status (${exchange}) ===`);
    console.log(`Product: ${status.config.productId}`);
    console.log(`Current Price: ${status.currentPrice.toFixed(2)} ${quoteCurrency}`);
    console.log(`Enabled: ${status.config.enabled}`);
    console.log(`Dry-Run: ${status.config.dryRun}`);
    console.log('');
    console.log('--- Allocation ---');
    console.log(`Total: ${status.config.totalAllocation.toFixed(2)} ${quoteCurrency}`);
    console.log(`Used: ${status.state.totalAllocated.toFixed(2)} ${quoteCurrency}`);
    console.log(`Remaining: ${status.state.remaining.toFixed(2)} ${quoteCurrency}`);
    console.log(`Interval Amount: ${status.state.intervalAmount.toFixed(2)} ${quoteCurrency}`);
    console.log('');
    console.log('--- Holdings ---');
    console.log(`Fund Size: ${status.state.usdcFundSize.toFixed(2)} ${quoteCurrency}`);
    console.log(`${baseCurrency} Reserves: ${status.state.assetReserves.toFixed(8)} ${baseCurrency}`);
    console.log(`Outstanding Sells: ${status.state.outstandingOrdersAsset.toFixed(8)} ${baseCurrency} (${status.state.outstandingOrdersUSDC.toFixed(2)} ${quoteCurrency})`);
    console.log(`Pending Orders: ${status.state.pendingOrders}`);
    console.log('');
    console.log('--- History ---');
    console.log(`Intervals Run: ${status.state.totalIntervalsRun}`);
    console.log(`Last Run: ${status.state.lastRunId || 'Never'}`);
    console.log(`Recent Fills: ${status.recentFills}`);
    console.log('');
    console.log('--- Config ---');
    console.log(`Interval Type: ${status.config.intervalType}`);
    console.log(`Sell Markup: +${status.config.sellMarkupPercent}%`);
    console.log(`Holdback: ${status.config.holdbackPercent}%`);
    console.log(`Max Buy Price: ${status.config.maxBuyPrice.toFixed(2)} ${quoteCurrency}`);

    return;
  }

  if (command === 'run') {
    // Run the interval cycle
    const config = getExchangeConfig(exchange);
    const baseCurrency = getBaseCurrency(config.productId);
    const quoteCurrency = getQuoteCurrency(config.productId);
    const result = await runIntervalCycle(exchange);

    console.log('');
    console.log(`=== Cycle Result (${exchange}) ===`);
    console.log(`Status: ${result.status}`);

    if (result.status === 'success' || result.status === 'dry_run_success') {
      console.log(`Bought: ${result.buyResult.assetAmount.toFixed(8)} ${baseCurrency} at ${result.buyResult.price.toFixed(2)} ${quoteCurrency}`);
      console.log(`Sell Order: ${result.sellOrder.baseSize.toFixed(8)} ${baseCurrency} at ${result.sellOrder.limitPrice.toFixed(2)} ${quoteCurrency}`);
      console.log(`Holdback: ${result.holdbackAsset.toFixed(8)} ${baseCurrency}`);
      console.log(`Total Reserves: ${result.state.assetReserves.toFixed(8)} ${baseCurrency}`);
      console.log(`Intervals Run: ${result.state.intervalsRun}`);
    } else if (result.status === 'already_ran') {
      console.log(`Last run: ${result.lastRunId}`);
    } else if (result.status === 'price_too_high') {
      console.log(`Current: ${result.currentPrice.toFixed(2)} ${quoteCurrency}, Max: ${result.maxBuyPrice.toFixed(2)} ${quoteCurrency}`);
    } else if (result.status === 'insufficient_balance') {
      console.log(`Available: ${result.available.toFixed(2)} ${quoteCurrency}, Required: ${result.required.toFixed(2)} ${quoteCurrency}`);
    } else if (result.status === 'disabled') {
      console.log(`Bot is disabled for ${exchange}. Enable in config to run.`);
    } else if (result.status === 'buy_fill_pending' || result.status === 'placement_unresolved') {
      console.log(result.message);
    }

    return;
  }

  if (command === 'debug') {
    // Debug mode - show raw account info
    console.log(`\n=== Debug: Account Information (${exchange}) ===\n`);

    const adapter = getAdapter(exchange);
    const config = getExchangeConfig(exchange);
    const baseCurrency = config?.productId
      ? getBaseCurrency(config.productId)
      : 'BTC';
    const quoteCurrency = config?.productId
      ? getQuoteCurrency(config.productId)
      : (exchange === 'gemini' ? 'USD' : 'USDC');

    // Show balances
    console.log(`--- ${quoteCurrency} Balance ---`);
    const quoteBalance = await adapter.getAccountBalance(quoteCurrency);
    console.log(`Available: ${quoteBalance.available.toFixed(2)}`);
    console.log(`Hold: ${quoteBalance.hold.toFixed(2)}`);
    console.log(`Total: ${quoteBalance.total.toFixed(2)}`);

    console.log(`\n--- ${baseCurrency} Balance ---`);
    const baseBalance = await adapter.getAccountBalance(baseCurrency);
    console.log(`Available: ${baseBalance.available.toFixed(8)}`);
    console.log(`Hold: ${baseBalance.hold.toFixed(8)}`);
    console.log(`Total: ${baseBalance.total.toFixed(8)}`);

    // Show product increments
    console.log(`\n--- Product: ${config.productId} ---`);
    const productIncrements = await adapter.getProductIncrements(config.productId);
    console.log(JSON.stringify(productIncrements, null, 2));

    return;
  }

  if (command === 'exchanges') {
    // List all configured exchanges
    console.log('\n=== Configured Exchanges ===\n');

    for (const ex of configuredExchanges) {
      const config = getExchangeConfig(ex);
      console.log(`${ex}:`);
      console.log(`  Product: ${config.productId}`);
      console.log(`  Enabled: ${config.enabled}`);
      console.log(`  Dry-Run: ${config.dryRun}`);
      console.log(`  Allocation: $${config.totalAllocation}`);
      console.log('');
    }

    return;
  }

  console.log('Usage: node index.js [command] [--exchange <exchange>]');
  console.log('');
  console.log('Commands:');
  console.log('  run        - Execute interval DCA cycle (default; requires Simple DCA and a stopped gateway)');
  console.log('  status     - Check status and reconcile existing fills without new trades (requires a stopped gateway)');
  console.log('  debug      - Show raw account information');
  console.log('  exchanges  - List all configured exchanges');
  console.log('');
  console.log('Options:');
  console.log('  --exchange, -e <name>  - Specify exchange (default: coinbase)');
  console.log('');
  console.log('Examples:');
  console.log('  node index.js status');
  console.log('  node index.js status --exchange gemini');
  console.log('  node index.js run -e coinbase');
};

main().then(() => releaseGatewayClaim(), err => {
  log('ERROR', `Fatal error: ${err.message}`);
  console.error(err);
  process.exit(1);
});
