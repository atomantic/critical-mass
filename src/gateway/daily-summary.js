// @ts-check
/**
 * The Telegram Daily Summary (issue #3093): per fund, the realized P&L and
 * filled orders since the previous summary, reserves marked at the current
 * price and the server's unrealized P&L, all in the fund's quote currency.
 *
 * The figures come from the fund's `regime:status` payload (the engine's, or
 * the stopped-fund synthesis when the engine cannot be asked), so they match
 * the dashboard. Each sent summary leaves a `{ date, realizedPnL }` baseline
 * per fund; the next one reports the difference.
 */

const path = require('node:path');
const { getConfiguredFunds, getFundConfig, getBaseCurrency, getQuoteCurrency } = require('../config/config-utils');
const { buildStoppedRegimeStatus } = require('../regime/regime-status');
const dryRunState = require('../engine/dry-run-state');
const { getCachedFillLedger } = require('../ledger/fill-ledger');
const { DATA_DIR } = require('../config/paths');
const { readJSON, createAsyncJsonWriter, fundKey } = require('../shared-utils');

/** Summary baselines (`funds`) and quiet-hours messages (`held`, `heldDropped`). */
const STATE_FILE = path.join(DATA_DIR, 'notifier-state.json');

/** @type {Record<string, any> | null} */
let cachedNotifierState = null;

const notifierStateWriter = createAsyncJsonWriter({
  labelPrefix: 'notifier-state',
});

/** @returns {Record<string, any>} */
const readNotifierState = () => {
  if (cachedNotifierState === null) {
    const loaded = readJSON(STATE_FILE, {});
    cachedNotifierState = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
  }
  return cachedNotifierState;
};

/**
 * @param {Record<string, any>} patch - Top-level keys to replace
 * @param {{ onError?: (err: Error, filepath: string) => void }} [options]
 */
const updateNotifierState = (patch, options) => {
  const nextState = { ...readNotifierState(), ...patch };
  cachedNotifierState = nextState;
  notifierStateWriter.enqueue(STATE_FILE, nextState, options);
};

/** Wait for any queued or in-flight notifier-state write to settle on disk. */
const flushNotifierState = () => notifierStateWriter.flush(STATE_FILE);

/** Clear the in-memory notifier-state cache so the next read reloads from disk. */
const resetNotifierStateCache = () => {
  cachedNotifierState = null;
};

/**
 * Characters reserved by Telegram's legacy Markdown parse_mode. Trade event
 * messages built by regime-engine/risk-manager are plain text, not intentional
 * markdown, so an unescaped `[`, `]`, `_`, `*`, or `` ` `` (e.g. "[DRY-RUN]",
 * "usdc_cap_exceeded") makes Telegram's parser reject the whole sendMessage
 * call with a 400 "can't parse entities" error, silently dropping delivery.
 */
const TELEGRAM_MARKDOWN_RESERVED_RE = /[_*`[\]]/g;

/**
 * Escape Telegram Markdown v1 reserved characters by prepending a backslash,
 * so plain-text event messages render literally instead of breaking the
 * parser or being interpreted as (possibly unbalanced) formatting.
 * @param {unknown} text
 * @returns {string}
 */
const escapeTelegramMarkdown = (text) => {
  if (typeof text !== 'string') return '';
  return text.replace(TELEGRAM_MARKDOWN_RESERVED_RE, '\\$&');
};

const DOLLAR_QUOTES = new Set(['USD', 'USDC', 'USDT']);
const TWO_DECIMAL_QUOTES = new Set(['EUR', 'GBP', 'SGD']);

/**
 * An amount in the fund's quote currency: `$` for dollar quotes, otherwise the
 * currency code, with 8 decimals for crypto quotes.
 * @param {number} value
 * @param {string} quote
 * @param {boolean} [signed] - Prefix gains with `+`
 */
const formatMoney = (value, quote, signed = false) => {
  const sign = value < 0 ? '-' : signed ? '+' : '';
  const abs = Math.abs(value);
  if (DOLLAR_QUOTES.has(quote)) return `${sign}$${abs.toFixed(2)}`;
  return `${sign}${abs.toFixed(TWO_DECIMAL_QUOTES.has(quote) ? 2 : 8)} ${quote}`;
};

/** @param {Date} date */
const formatSince = (date) => date.toLocaleString('en-US', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

/** @param {Object} [status] - Running or stopped fund status */
const realizedQuoteOf = (status) => status?.apy?.realizedReturn ?? status?.position?.realizedPnL ?? 0;

/**
 * Lines for one fund. Pure with respect to its inputs.
 * @param {string} exchange
 * @param {string} pair
 * @param {Object} status - `regime:status` payload (`position`, `regime`, `market`)
 * @param {Object} fundConfig - `getFundConfig(exchange, pair)` result
 * @param {Object} [period]
 * @param {{date: string, realizedPnL: number}|null} [period.baseline] - Snapshot taken by the previous summary
 * @param {Array<{orderId: string, side: string}>} [period.fills] - Fills since that snapshot (since midnight without one)
 * @returns {string[]}
 */
const formatFundSummaryLines = (exchange, pair, status, fundConfig, { baseline = null, fills = [] } = {}) => {
  const mode = status.regime?.mode || 'N/A';
  const pos = status.position || {};
  const price = Number(status.market?.lastPrice) || 0;
  const productId = fundConfig?.productId || pair;
  const asset = getBaseCurrency(fundConfig?.productId);
  const quote = getQuoteCurrency(productId);
  const realized = realizedQuoteOf(status);
  const reserves = pos.realizedAssetPnL || 0;
  const held = pos.totalAsset || 0;

  const period = baseline ? `since ${formatSince(new Date(baseline.date))}` : 'today';
  const delta = baseline ? formatMoney(realized - baseline.realizedPnL, quote, true) : 'n/a (first summary)';

  const orders = new Map(fills.map((fill) => [fill.orderId, fill.side]));
  const buys = [...orders.values()].filter((side) => side === 'buy').length;

  const reservesValue = price > 0 ? formatMoney(reserves * price, quote) : 'no price';
  const unrealized = price > 0 || held === 0
    ? formatMoney(pos.unrealizedPnL || 0, quote, true)
    : 'n/a (no price)';

  return [
    `*${exchange}* ${escapeTelegramMarkdown(pair)} (${escapeTelegramMarkdown(mode)})`,
    `  Position: ${held.toFixed(8)} ${asset}`,
    `  Realized ${period}: ${delta}`,
    `  Filled orders ${period}: ${orders.size} (${buys} buy, ${orders.size - buys} sell)`,
    `  Reserves: ${reserves.toFixed(8)} ${asset} (${reservesValue})`,
    `  Unrealized P&L: ${unrealized}`,
    `  Realized all-time: ${formatMoney(realized, quote)}`,
    `  Cycles: ${pos.cyclesCompleted || 0}, Current buys: ${pos.cycleBuys || 0}`,
    '',
  ];
};

/**
 * @param {string} exchange
 * @param {string} pair
 * @param {((exchange: string, pair: string) => Promise<any>)|undefined} requestStatus
 */
const loadStatus = async (exchange, pair, requestStatus) => {
  // An unreachable engine falls back to what is on disk.
  const reply = requestStatus ? await requestStatus(exchange, pair).catch(() => null) : null;
  if (reply?.success === false) throw new Error(reply.error);
  return reply?.status ?? buildStoppedRegimeStatus(exchange, pair);
};

/**
 * @param {string} exchange
 * @param {string} pair
 * @param {Object} fundConfig
 * @param {number} since - Epoch ms, exclusive
 * @param {number} until - Epoch ms, inclusive; the next summary's `since`
 * @returns {Array<{orderId: string, side: string}>}
 */
const loadFills = (exchange, pair, fundConfig, since, until) => {
  const within = (at) => at > since && at <= until;
  if (fundConfig.dryRun === true) {
    const orders = dryRunState.peekState(exchange, pair)?.executor?.filledOrders || [];
    return orders.filter((order) => within(order.filledAt || 0));
  }
  return getCachedFillLedger(exchange, fundConfig.productId || pair, pair)
    .getAllFills()
    .filter((fill) => within(fill.timestamp));
};

/**
 * Build the summary lines for every configured fund. `commit()` stores this
 * summary's baselines; call it once the message was delivered.
 * @param {Object} options
 * @param {(exchange: string, pair: string) => Promise<any>} [options.requestStatus] - `regime:status` over engine IPC
 * @param {{warn: (message: string, data?: Object) => void}} options.logger
 * @returns {Promise<{lines: string[], commit: () => void}>}
 */
const buildDailySummary = async ({ requestStatus, logger }) => {
  const baselines = { ...readNotifierState().funds };
  const now = new Date();
  const midnight = new Date(now).setHours(0, 0, 0, 0);

  // Iterate configured FUNDS (exchange+pair), not just exchanges: an exchange
  // can carry several, and productId lives on the fund config block.
  const sections = await Promise.all(getConfiguredFunds().map(async ({ exchange, pair }) => {
    // Each fund is isolated: one unreadable state file yields a warning line
    // instead of aborting the summary.
    try {
      const fundConfig = getFundConfig(exchange, pair);
      const status = await loadStatus(exchange, pair, requestStatus);
      const key = fundKey(exchange, pair);
      const dryRun = fundConfig.dryRun === true;
      // Paper and live totals are unrelated, so a mode switch starts over.
      const baseline = baselines[key]?.dryRun === dryRun ? baselines[key] : null;
      const since = baseline ? Date.parse(baseline.date) : midnight;
      // Cut off after the snapshot: a fill arriving while it was read belongs
      // to this period only.
      const cutoff = new Date();
      const fills = loadFills(exchange, pair, fundConfig, since, cutoff.getTime());
      const lines = formatFundSummaryLines(exchange, pair, status ?? {}, fundConfig, { baseline, fills });
      baselines[key] = { date: cutoff.toISOString(), realizedPnL: realizedQuoteOf(status), dryRun };
      return lines;
    } catch (err) {
      // The exception text can carry local paths or fragments of the state
      // file, so the chat gets a fixed line and the detail stays in the log.
      logger.warn(`⚠️ 📨 Daily summary could not read ${exchange}/${pair}: ${err.message}`, {
        action: 'daily-summary', exchange, pair, error: err.message,
      });
      return [`*${exchange}* ${escapeTelegramMarkdown(pair)}: state unreadable (see server log)`, ''];
    }
  }));

  return {
    lines: sections.flat(),
    commit: () => updateNotifierState({ funds: baselines }, {
      onError: (err) => logger.warn(`⚠️ 📨 Could not save daily summary baselines: ${err.message}`, {
        action: 'daily-summary', error: err.message,
      }),
    }),
  };
};

module.exports = {
  buildDailySummary, formatFundSummaryLines, escapeTelegramMarkdown,
  readNotifierState, updateNotifierState, flushNotifierState, resetNotifierStateCache, STATE_FILE,
};
