#!/usr/bin/env node
// @ts-check
/**
 * Compare aggressiveness rules on past daily prices for one fund
 * (src/regime/aggressiveness-replay.js): a fixed Moderate level, the old
 * depression-score suggestion, and the new trend rules with Auto-follow and
 * Cash Pacing on.
 *
 *   node scripts/replay-aggressiveness.js --exchange <x> --pair <p> [--days 1095] [--candles FILE]
 *
 * Read-only: it reads the saved config (fund cap, base buy, minimum order,
 * presets) and public daily candles, and writes nothing. It needs no API keys.
 * --candles reads a JSON file instead of the exchange: an array of
 * {timestamp, high, close} or an object with a `candles` array (the format of
 * the engine's long-term candle cache). --days applies to the exchange fetch.
 */

const fs = require('node:fs');
const { createBoundedFetch } = require('../src/bounded-fetch');
const { toGeminiSymbol } = require('../src/adapters/gemini/symbol');
const { toCryptocomSymbol } = require('../src/adapters/cryptocom/symbol');

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 1095;
const MAX_DAYS = 3650;
// Coinbase returns at most 350 candles a request, Crypto.com 300.
const PAGE_DAYS = 290;
const LEVELS = ['conservative', 'moderate', 'aggressive', 'maximum'];
const MODES = /** @type {const} */ ([
  ['fixed-moderate', 'Fixed Moderate'],
  ['old-suggestion', 'Old suggestion'],
  ['new', 'New'],
]);
const CAVEAT = 'Estimates from daily prices. They leave out intraday fills, fees, ladders and volatility scaling.';

/** @typedef {{timestamp: number, open?: number, high: number, low?: number, close: number}} Candle */

/**
 * One page request per exchange format.
 * @type {Record<string, {paged: boolean, url: (productId: string, startMs: number, endMs: number) => string, parse: (body: any) => Candle[]}>}
 */
const SOURCES = {
  coinbase: {
    paged: true,
    url: (productId, startMs, endMs) => `https://api.coinbase.com/api/v3/brokerage/market/products/${encodeURIComponent(productId)}/candles`
      + `?start=${Math.floor(startMs / 1000)}&end=${Math.floor(endMs / 1000)}&granularity=ONE_DAY&limit=300`,
    parse: (body) => {
      if (!Array.isArray(body?.candles)) throw new Error('unexpected response');
      return body.candles.map((c) => ({ timestamp: Number(c.start) * 1000, high: Number(c.high), close: Number(c.close) }));
    },
  },
  gemini: {
    // Gemini returns its whole daily history in one response.
    paged: false,
    url: (productId) => `https://api.gemini.com/v2/candles/${encodeURIComponent(toGeminiSymbol(productId))}/1day`,
    parse: (body) => {
      if (!Array.isArray(body)) throw new Error('unexpected response');
      return body.map((c) => ({ timestamp: Number(c[0]), high: Number(c[2]), close: Number(c[4]) }));
    },
  },
  cryptocom: {
    paged: true,
    url: (productId, startMs, endMs) => 'https://api.crypto.com/exchange/v1/public/get-candlestick'
      + `?instrument_name=${encodeURIComponent(toCryptocomSymbol(productId))}&timeframe=1D&start_ts=${startMs}&end_ts=${endMs}&count=300`,
    parse: (body) => {
      if (body?.code !== 0 || !Array.isArray(body?.result?.data)) throw new Error(`unexpected response (code ${body?.code})`);
      return body.result.data.map((c) => ({ timestamp: Number(c.t), high: Number(c.h), close: Number(c.c) }));
    },
  },
};

/**
 * Completed daily candles for the last `days` days from the exchange's public
 * market data, oldest first. At most ceil(days / 290) requests.
 * @param {{exchange: string, productId: string, days: number, now?: number, fetchImpl?: typeof fetch}} input
 * @returns {Promise<Candle[]>}
 */
const fetchDailyCandles = async ({ exchange, productId, days, now = Date.now(), fetchImpl = globalThis.fetch }) => {
  const source = SOURCES[exchange];
  if (!source) throw new Error(`Unknown exchange: ${exchange} (expected ${Object.keys(SOURCES).join(', ')})`);
  const boundedFetch = createBoundedFetch(fetchImpl, { label: `${exchange} candles`, timeoutMs: 20_000, maxResponseBytes: 5 * 1024 * 1024 });
  const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const startMs = todayStart - days * DAY_MS;
  const pages = source.paged ? [] : [[startMs, now]];
  for (let cursor = startMs; source.paged && cursor < now; cursor += PAGE_DAYS * DAY_MS) {
    pages.push([cursor, Math.min(cursor + PAGE_DAYS * DAY_MS, now)]);
  }
  /** @type {Map<number, Candle>} */
  const byTs = new Map();
  for (const [from, to] of pages) {
    let rows;
    try {
      const response = await boundedFetch(source.url(productId, from, to));
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      rows = source.parse(await response.json());
    } catch (err) {
      throw new Error(`Could not fetch daily candles from ${exchange}: ${err.message}`, { cause: err });
    }
    for (const c of rows) byTs.set(c.timestamp, c);
  }
  // Only completed days inside the window; the still-forming day is dropped.
  return [...byTs.values()]
    .filter((c) => Number.isFinite(c.timestamp) && c.timestamp >= startMs && c.timestamp + DAY_MS <= now)
    .sort((a, b) => a.timestamp - b.timestamp);
};

/** @param {number} ms */
const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * One line on the daily history: how many days, which dates, and whether the
 * exchange returned less than was asked for.
 * @param {{requestedDays: number|null, candles: Candle[]}} input - requestedDays null for a candle file
 * @returns {string}
 */
const describeHistory = ({ requestedDays, candles }) => {
  if (candles.length === 0) return 'Daily history: none.';
  const first = candles[0].timestamp;
  const last = candles[candles.length - 1].timestamp;
  let text = `Daily history: ${candles.length} completed days, ${dateOf(first)} to ${dateOf(last)}.`;
  const missing = Math.round((last - first) / DAY_MS) + 1 - candles.length;
  if (missing > 0) text += ` ${missing} days inside that range have no candle.`;
  // The window's last day may still be forming, so one day short is complete.
  if (requestedDays !== null && candles.length < requestedDays - 1) {
    text += ` The exchange returned less history than the ${requestedDays} days asked for.`;
  }
  return text;
};

/** @param {number} n */
const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** @param {number} n */
const price = (n) => (n >= 100 ? money(n) : `$${n.toPrecision(5)}`);
/** @param {number} n */
const pct = (n) => `${n.toFixed(1)}%`;
/** @param {string} level */
const label = (level) => level.charAt(0).toUpperCase() + level.slice(1);
/** @param {number} ms */
const duration = (ms) => {
  const minutes = Math.round(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean).join(' ') || '0m';
};

/** @typedef {ReturnType<typeof import('../src/regime/aggressiveness-replay').replayAggressiveness>} ReplayResult */
/** @typedef {[string, (r: ReplayResult) => string]} Row */

/** @param {Row[]} rows @param {Record<string, ReplayResult>} results @param {number} width */
const table = (rows, results, width) => {
  const col = 22;
  return [
    `${''.padEnd(width)}${MODES.map(([, name]) => name.padStart(col)).join('')}`,
    ...rows.map(([name, value]) => `${name.padEnd(width)}${MODES.map(([mode]) => value(results[mode]).padStart(col)).join('')}`),
  ];
};

/** @type {Record<string, Row>} */
const ROW = {
  lowest: ['Lowest cash left', (r) => pct(r.minCashLeftPct)],
  end: ['Cash left at the end', (r) => pct(r.finalCashLeftPct)],
  average: ['Average cash left', (r) => pct(r.avgCashLeftPct)],
  below: ['Days below 10% cash', (r) => pct(r.daysBelow10PctShare * 100)],
  first: ['First day below 10% cash', (r) => r.firstDayBelow10Pct ?? 'never'],
  realized: ['Realized profit', (r) => money(r.realizedProfit)],
  total: ['Total vs start cash', (r) => `${r.totalReturnPct >= 0 ? '+' : ''}${pct(r.totalReturnPct)}`],
};

/**
 * @param {{
 *   exchange: string, pair: string, history: string,
 *   fund: {cap: number, baseSize: number, minSize: number, lookbackDays: number},
 *   currentLevel: string|null,
 *   switches: {autoFollow: boolean, pacing: boolean, macro: boolean, longTermBias: boolean},
 *   presets: Record<string, Record<string, number>>,
 *   results: Record<string, ReplayResult>,
 *   fastest: Record<string, ReplayResult>,
 * }} input - `results` spaced by maxIntervalMs, `fastest` by minIntervalMs
 * @returns {string}
 */
const formatReport = ({ exchange, pair, history, fund, currentLevel, switches, presets, results, fastest }) => {
  const sample = results.new;
  /** @type {Row[]} */
  const rows = [
    ROW.lowest, ROW.end, ROW.average, ROW.below, ROW.first,
    ['Buys', (r) => String(r.buys)],
    ['Buys made smaller or later by Cash Pacing', (r) => String(r.daily.reduce((sum, day) => sum + day.pacedBuys, 0))],
    ['Sales', (r) => String(r.sells)],
    ['Spent on buys', (r) => money(r.spentUsd)],
    ROW.realized,
    ['Still held, cost', (r) => money(r.heldCost)],
    ['Still held, value at last close', (r) => money(r.heldValue)],
    ['Total value (cash + held)', (r) => money(r.totalValue)],
    ROW.total,
    ['Longest hold', (r) => `${r.longestHold.days} days${r.longestHold.open ? ' (still held)' : ''}`],
    ...LEVELS.map((level) => /** @type {Row} */ ([`Days at ${label(level)}`, (r) => String(r.daysAtLevel[level])])),
  ];
  const width = Math.max(...rows.map(([name]) => name.length)) + 2;
  const waits = (/** @type {string} */ key) => LEVELS.map((level) => `${label(level)} ${duration(presets[level][key])}`).join(', ');
  const onOff = (/** @type {boolean} */ on) => (on ? 'on' : 'off');
  const switchesOn = [switches.autoFollow && 'Auto-follow', switches.pacing && 'Cash Pacing'].filter(Boolean);
  const differences = [
    currentLevel === 'moderate' ? '' : currentLevel ? `it is at ${label(currentLevel)}` : 'it matches no preset',
    switchesOn.length ? `${switchesOn.join(' and ')} ${switchesOn.length > 1 ? 'are' : 'is'} on` : '',
  ].filter(Boolean);
  const baseline = differences.length === 0
    ? 'Fixed Moderate is this fund\'s current setting.'
    : `Fixed Moderate is not this fund's current setting: ${differences.join(', and ')}.`;
  const lines = [
    `Aggressiveness replay: ${exchange} ${pair}`,
    history,
    `Replay: ${sample.from} to ${sample.to} (${sample.days} days), after the trend's warm-up. Every mode starts that day with ${money(sample.startCash)}.`,
    `Fund: cap ${money(fund.cap)}, base buy ${money(fund.baseSize)}, minimum order ${money(fund.minSize)}, long-term lookback ${fund.lookbackDays} days.`,
    `Current level: ${currentLevel ? `${label(currentLevel)} (matches the ${label(currentLevel)} preset)` : 'Custom (matches no preset)'}; Auto-follow ${onOff(switches.autoFollow)}, Cash Pacing ${onOff(switches.pacing)}.`,
    baseline,
    `Longest buy waits (maxIntervalMs): ${waits('maxIntervalMs')}.`,
    `Shortest buy waits (minIntervalMs): ${waits('minIntervalMs')}.`,
    '',
    'Slowest buying: one buy per maxIntervalMs, stretched by Cash Pacing.',
    ...table(rows, results, width),
    '',
    'Fastest the buy waits allow: one buy per minIntervalMs, stretched the same way.',
    ...table([ROW.lowest, ROW.end, ROW.average, ROW.below, ROW.first, ROW.realized, ROW.total], fastest, width),
    'Live falls between the two on timing: it also buys on volatility, no faster than minIntervalMs, and at least once per maxIntervalMs.',
    '',
    CAVEAT,
    'New = Auto-follow and Cash Pacing both on. Old suggestion = the removed depression-score level (thresholds 0.25, 0.50, 0.75), followed every day with no delay and no pacing.',
    `New needs Macro Regime and Long-Term Bias on: with either off, Auto-follow and Cash Pacing do nothing. This fund: Macro Regime ${onOff(switches.macro)}, Long-Term Bias ${onOff(switches.longTermBias)}.`,
    'Cash left = the cap minus the cost of what is held. Sales return their proceeds, so profit is reused up to the cap.',
    'Each buy is priced at its day\'s close, every lot sells whole at +1.5% on the first later day whose high reaches it, and no holdback is kept.',
    'Buy size: base buy times the liquidity factor below the average cost of what is held (capped at 1 for New in a downtrend), then Cash Pacing for New.',
    'A level changes only the wait between buys here. Live, it also scales buy size in CAUTION and TREND (at the shipped presets Conservative buys nothing in TREND).',
    'Left out: macro multipliers, the cycle buy limit (maxCycleBuys), fees, ladders and exchange outages.',
    'Live buys are smaller in the macro DECLINE mode (0.4x by default), so spending in falls can be overstated here, for New most of all.',
  ];
  for (const [mode, name] of MODES) {
    const r = results[mode];
    if (mode === 'fixed-moderate') continue;
    lines.push('', `Level changes, ${name.toLowerCase()}, slowest buying (start ${label(r.startLevel)}; dated by the close that caused it, in effect from the next day):`);
    if (r.changes.length === 0) lines.push('  none');
    for (const c of r.changes) lines.push(`  ${c.date}  ${price(c.close).padStart(12)}  ${label(c.from ?? '')} -> ${label(c.to)}`);
  }
  return lines.join('\n');
};

/** @param {string[]} argv */
const parseArgs = (argv) => {
  /** @type {Record<string, string>} */
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!['--exchange', '--pair', '--days', '--candles'].includes(key) || value === undefined) {
      throw new Error(`Unexpected argument: ${key}`);
    }
    args[key.slice(2)] = value;
  }
  if (!args.exchange || !args.pair) throw new Error('--exchange and --pair are required');
  const days = args.days === undefined ? DEFAULT_DAYS : Number(args.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Error(`--days must be a whole number from 1 to ${MAX_DAYS}`);
  return { exchange: args.exchange, pair: args.pair, days, candleFile: args.candles ?? null };
};

/** @param {string} file @returns {Candle[]} */
const readCandleFile = (file) => {
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read candles from ${file}: ${err.message}`, { cause: err });
  }
  const rows = Array.isArray(body) ? body : body?.candles;
  if (!Array.isArray(rows)) throw new Error(`${file} holds no candle array`);
  const now = Date.now();
  return rows
    .map((c) => ({ timestamp: Number(c?.timestamp), high: Number(c?.high), close: Number(c?.close) }))
    .filter((c) => Number.isFinite(c.timestamp) && c.timestamp + DAY_MS <= now)
    .sort((a, b) => a.timestamp - b.timestamp);
};

const main = async () => {
  const { exchange, pair: requestedPair, days, candleFile } = parseArgs(process.argv.slice(2));
  // A data directory set only in .env must apply before any module resolves paths.
  require('../src/runtime-env').loadRuntimeEnv();
  const { resolveConfiguredPair, getFundConfig, getRegimeConfig, getAggressivenessPresets } = require('../src/config/config-utils');
  const { replayAggressiveness } = require('../src/regime/aggressiveness-replay');
  const { detectLevelByValues } = require('../src/config/regime-preset-contract');

  const { pair, error } = resolveConfiguredPair(exchange, requestedPair);
  if (!pair) throw new Error(/** @type {string} */ (error));
  const fundConfig = getFundConfig(exchange, pair);
  const regime = getRegimeConfig(exchange, pair);
  const presets = getAggressivenessPresets();
  const fund = {
    cap: regime.maxUsdcDeployed,
    baseSize: regime.baseSizeUsdc,
    // As regime-entry.js minOrderSize().
    minSize: regime.minOrderSizeUsdc || fundConfig.minOrderSize || 1,
    lookbackDays: regime.longTermLookbackDays || 365,
  };
  const sizer = {
    harvestScale: regime.harvestScale,
    liquidityFactorCap: regime.liquidityFactorCap,
    divergenceScalePct: regime.divergenceScalePct,
  };

  const candles = candleFile
    ? readCandleFile(candleFile)
    : await fetchDailyCandles({ exchange, productId: fundConfig.productId || pair, days });
  const history = `${describeHistory({ requestedDays: candleFile ? null : days, candles })}${candleFile ? ` Read from ${candleFile}.` : ''}`;
  const run = (/** @type {'maxIntervalMs'|'minIntervalMs'} */ waitKey) => Object.fromEntries(
    MODES.map(([mode]) => [mode, replayAggressiveness({ candles, presets, mode, sizer, waitKey, ...fund })]),
  );
  console.log(formatReport({
    exchange, pair, history, fund, presets,
    currentLevel: detectLevelByValues(regime, presets),
    switches: {
      autoFollow: regime.aggressivenessAutoFollow === true,
      pacing: regime.cashPacingEnabled === true,
      macro: regime.macroEnabled === true,
      longTermBias: regime.longTermBiasEnabled !== false,
    },
    results: run('maxIntervalMs'),
    fastest: run('minIntervalMs'),
  }));
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { fetchDailyCandles, describeHistory, formatReport };
