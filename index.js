require('./src/runtime-env').loadRuntimeEnv();

const { log } = require('./src/logger');
const { getAdapter } = require('./src/adapters');
const { getConfiguredFunds, getFundConfig, getConfiguredExchanges, getBaseCurrency, getQuoteCurrency } = require('./src/config/config-utils');
const { guardCurrentLayout } = require('./src/config/layout-preflight');

const COMMANDS = ['debug', 'exchanges'];

/**
 * Parse command line arguments
 * @returns {{command: string | null, exchange: string, flags: Object}}
 */
const parseArgs = () => {
  const args = process.argv.slice(2);
  const result = {
    command: null,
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
    } else if (!result.command) {
      result.command = arg;
    }
  }

  return result;
};

const printUsage = () => {
  console.log('Usage: node index.js <command> [--exchange <exchange>]');
  console.log('');
  console.log('Commands:');
  console.log('  debug      - Show raw account information');
  console.log('  exchanges  - List all configured exchanges');
  console.log('');
  console.log('Options:');
  console.log('  --exchange, -e <name>  - Specify exchange (default: coinbase)');
  console.log('');
  console.log('Examples:');
  console.log('  node index.js debug --exchange gemini');
  console.log('  node index.js exchanges');
};

/**
 * Main entry point
 */
const main = async () => {
  const { command, exchange } = parseArgs();

  if (!command) {
    printUsage();
    return;
  }

  if (command === 'run' || command === 'status') {
    console.log(`\`run\` and \`status\` were Simple DCA commands and have been removed. Use the admin dashboard; Convert DCA moves a fund's Simple DCA records into the regime engine.`);
    console.log('');
    printUsage();
    process.exit(1);
    return;
  }

  if (!COMMANDS.includes(command)) {
    console.log(`Unknown command '${command}'.`);
    console.log('');
    printUsage();
    process.exit(1);
    return;
  }

  log('INFO', `Starting Critical Mass (command: ${command}, exchange: ${exchange})`);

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

  const configuredFunds = getConfiguredFunds();

  if (command === 'debug') {
    // Debug mode - show raw account info across all configured funds on this exchange
    console.log(`\n=== Debug: Account Information (${exchange}) ===\n`);

    const adapter = getAdapter(exchange);
    const exchangeFunds = configuredFunds.filter((f) => f.exchange === exchange);
    const fundEntries = exchangeFunds.length > 0
      ? exchangeFunds.map(({ pair }) => ({ pair, config: getFundConfig(exchange, pair) }))
      : [{ pair: null, config: getFundConfig(exchange) }];

    const quoteCurrencies = [];
    const baseCurrencies = [];
    const productIds = [];
    for (const { config } of fundEntries) {
      const baseCurrency = config?.productId
        ? getBaseCurrency(config.productId)
        : 'BTC';
      const quoteCurrency = config?.productId
        ? getQuoteCurrency(config.productId)
        : (exchange === 'gemini' ? 'USD' : 'USDC');
      if (!quoteCurrencies.includes(quoteCurrency)) quoteCurrencies.push(quoteCurrency);
      if (!baseCurrencies.includes(baseCurrency)) baseCurrencies.push(baseCurrency);
      if (config?.productId && !productIds.includes(config.productId)) productIds.push(config.productId);
    }

    // Show unique quote and base balances
    for (const quoteCurrency of quoteCurrencies) {
      console.log(`--- ${quoteCurrency} Balance ---`);
      const quoteBalance = await adapter.getAccountBalance(quoteCurrency);
      console.log(`Available: ${quoteBalance.available.toFixed(2)}`);
      console.log(`Hold: ${quoteBalance.hold.toFixed(2)}`);
      console.log(`Total: ${quoteBalance.total.toFixed(2)}`);
      console.log('');
    }

    for (const baseCurrency of baseCurrencies) {
      console.log(`--- ${baseCurrency} Balance ---`);
      const baseBalance = await adapter.getAccountBalance(baseCurrency);
      console.log(`Available: ${baseBalance.available.toFixed(8)}`);
      console.log(`Hold: ${baseBalance.hold.toFixed(8)}`);
      console.log(`Total: ${baseBalance.total.toFixed(8)}`);
      console.log('');
    }

    // Show product increments for every configured fund on the exchange
    for (const productId of productIds) {
      console.log(`--- Product: ${productId} ---`);
      const productIncrements = await adapter.getProductIncrements(productId);
      console.log(JSON.stringify(productIncrements, null, 2));
      console.log('');
    }

    return;
  }

  // exchanges: list all configured exchanges and their funds
  console.log('\n=== Configured Exchanges ===\n');

  for (const ex of configuredExchanges) {
    const funds = configuredFunds.filter((f) => f.exchange === ex);
    console.log(`${ex}:`);
    if (funds.length === 0) {
      const config = getFundConfig(ex);
      console.log(`  Product: ${config.productId}`);
      console.log(`  Dry-Run: ${config.dryRun}`);
    } else {
      for (const { pair } of funds) {
        const config = getFundConfig(ex, pair);
        const label = funds.length > 1 ? ` [${pair}]` : '';
        console.log(`  Product${label}: ${config.productId}`);
        console.log(`  Dry-Run${label}: ${config.dryRun}`);
      }
    }
    console.log('');
  }
};

main().catch(err => {
  log('ERROR', `Fatal error: ${err.message}`);
  console.error(err);
  process.exit(1);
});
