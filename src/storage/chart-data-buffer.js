// @ts-check
/**
 * Chart Data Buffer
 *
 * Server-side buffer for chart data that persists across page reloads
 * and server restarts. Saves to disk periodically and loads on startup.
 */
const fs = require('fs');
const path = require('path');
const { resolveFundDataDir } = require('../config/fund-paths');
const { createContextLogger } = require('../logger');
const { fundKey } = require('../shared-utils');
const { atomicWriteSync } = require('./durable-write');

const chartDataLogger = createContextLogger();

// Maximum data retention (1 hour in milliseconds)
const MAX_RETENTION_MS = 60 * 60 * 1000;

// Minimum interval between data points (to prevent over-sampling)
const MIN_SAMPLE_INTERVAL_MS = 1000;

// Hard cap on array length as safety net (1 hour at 1 sample/sec = 3600, add buffer)
const MAX_POINTS = 4000;

// Chart history is disposable and is rebuilt from live samples. Graceful
// shutdown and backup pauses still flush the latest samples immediately.
const SAVE_INTERVAL_MS = 5 * 60 * 1000;
// Let arrays grow by at most 10% beyond one hour between reads or saves.
const TRIM_THRESHOLD = Math.ceil((MAX_RETENTION_MS / MIN_SAMPLE_INTERVAL_MS) * 1.1);

/**
 * Get the file path for persisted chart data.
 * Read-only path resolution — does NOT create the directory. saveToDisk()
 * mkdirs before writing.
 * @param {string} exchange
 * @param {string} [pair]
 * @returns {string}
 */
const getFilePath = (exchange, pair) => path.join(resolveFundDataDir(exchange, pair), 'chart-data-buffer.json');

/**
 * Create a chart data buffer for a fund (exchange + pair).
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {Object} Chart data buffer instance
 */
const createChartDataBuffer = (exchange, pair) => {
  const logger = createContextLogger({ exchange, pair });
  let priceHistory = [];
  let atrHistory = [];
  let regimeHistory = [];
  let lastSampleTime = 0;
  let dirty = false;
  let saveTimer = null;

  /**
   * Trim old data from an array (time-based + hard cap)
   * @param {Array} data - Data array
   * @returns {Array} The same array, trimmed in place
   */
  const trimOldData = (data) => {
    const cutoff = Date.now() - MAX_RETENTION_MS;
    let firstValid = 0;
    while (firstValid < data.length && data[firstValid].timestamp <= cutoff) firstValid++;
    if (firstValid > 0) data.splice(0, firstValid);
    if (data.length > MAX_POINTS) data.splice(0, data.length - MAX_POINTS);
    return data;
  };

  /**
   * Save buffer to disk
   */
  const saveToDisk = () => {
    if (!dirty) return;
    // Runs from a setInterval — a thrown fs error here would crash the
    // process, so catch and log instead (leaving dirty=true to retry).
    let filePath = null;
    try {
      filePath = getFilePath(exchange, pair);
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const data = {
        priceHistory: trimOldData(priceHistory),
        atrHistory: trimOldData(atrHistory),
        regimeHistory: trimOldData(regimeHistory),
        savedAt: Date.now(),
      };
      // Rename-in-place: a crash or SIGKILL mid-write must not leave a torn
      // file that loadFromDisk discards (losing the whole chart history).
      atomicWriteSync(filePath, JSON.stringify(data));
      dirty = false;
    } catch (err) {
      logger.warn(`⚠️ chart buffer save failed for ${exchange}: ${err.message}`, {
        filePath,
        error: err.message,
      });
    }
  };

  /**
   * Load buffer from disk
   */
  const loadFromDisk = () => {
    const filePath = getFilePath(exchange, pair);
    if (!fs.existsSync(filePath)) return;
    let data;
    // A corrupt/truncated persisted buffer must not crash engine startup;
    // fall back to an empty buffer on parse failure.
    try {
      data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      logger.warn(`⚠️ chart buffer load failed for ${exchange} (starting empty): ${err.message}`, {
        filePath,
        error: err.message,
      });
      return;
    }
    if (data.priceHistory) priceHistory = trimOldData(data.priceHistory);
    if (data.atrHistory) atrHistory = trimOldData(data.atrHistory);
    if (data.regimeHistory) regimeHistory = trimOldData(data.regimeHistory);
    const loaded = priceHistory.length + atrHistory.length + regimeHistory.length;
    if (loaded > 0) {
      const ageSeconds = data.savedAt ? Math.round((Date.now() - data.savedAt) / 1000) : null;
      const age = ageSeconds ?? '?';
      logger.info(`📊 chart buffer loaded for ${exchange}: ${priceHistory.length} price, ${atrHistory.length} atr, ${regimeHistory.length} regime points (saved ${age}s ago)`, {
        filePath,
        pricePointCount: priceHistory.length,
        atrPointCount: atrHistory.length,
        regimePointCount: regimeHistory.length,
        ageSeconds,
      });
    }
  };

  // Load persisted data on creation
  loadFromDisk();

  // Periodic save to disk
  saveTimer = setInterval(saveToDisk, SAVE_INTERVAL_MS);

  /**
   * Process incoming status update and buffer chart data
   * @param {Object} status - Regime engine status
   */
  const processStatus = (status) => {
    if (!status?.market) return;

    const now = Date.now();

    // Rate limit sampling to prevent over-accumulation
    if (now - lastSampleTime < MIN_SAMPLE_INTERVAL_MS) return;
    lastSampleTime = now;

    const { market, regime } = status;

    // Add price data point
    if (market.lastPrice) {
      const pricePoint = {
        timestamp: now,
        price: market.lastPrice,
        atr1m: market.atr1m || 0,
        atr5m: market.atr5m || 0,
      };

      priceHistory.push(pricePoint);
      if (priceHistory.length > TRIM_THRESHOLD) trimOldData(priceHistory);
      dirty = true;
    }

    // Add ATR/volatility data point
    if (market.atr1m !== undefined || market.realizedVol !== undefined) {
      const atrPoint = {
        timestamp: now,
        atr1m: market.atr1m || 0,
        atr5m: market.atr5m || 0,
        realizedVol: market.realizedVol || 0,
        volBaseline: market.volBaseline || 0,
      };

      atrHistory.push(atrPoint);
      if (atrHistory.length > TRIM_THRESHOLD) trimOldData(atrHistory);
      dirty = true;
    }

    // Track regime changes (only add when regime mode changes)
    if (regime?.mode) {
      trimOldData(regimeHistory);
      const lastRegime = regimeHistory[regimeHistory.length - 1];

      // Only add if regime mode changed or this is the first entry
      if (!lastRegime || lastRegime.mode !== regime.mode) {
        regimeHistory.push({
          timestamp: now,
          mode: regime.mode,
          since: regime.since,
        });
        dirty = true;
      }
    }
  };

  /**
   * Get current buffered chart data
   * @returns {Object} Chart data
   */
  const getData = () => {
    trimOldData(priceHistory);
    trimOldData(atrHistory);
    trimOldData(regimeHistory);
    return { priceHistory, atrHistory, regimeHistory, exchange, timestamp: Date.now() };
  };

  /**
   * Clear all buffered data
   */
  const clear = () => {
    priceHistory = [];
    atrHistory = [];
    regimeHistory = [];
    lastSampleTime = 0;
    dirty = true;
    saveToDisk();
  };

  /**
   * Get stats about the buffer
   * @returns {Object} Buffer stats
   */
  const getStats = () => ({
    pricePoints: priceHistory.length,
    atrPoints: atrHistory.length,
    regimePoints: regimeHistory.length,
    oldestTimestamp: priceHistory[0]?.timestamp || null,
    newestTimestamp: priceHistory[priceHistory.length - 1]?.timestamp || null,
  });

  /**
   * Flush to disk and stop the save timer
   */
  const shutdown = () => {
    saveToDisk();
    if (saveTimer) clearInterval(saveTimer);
  };

  return {
    processStatus,
    getData,
    clear,
    getStats,
    shutdown,
    resume: () => { if (saveTimer) clearInterval(saveTimer); saveTimer = setInterval(saveToDisk, SAVE_INTERVAL_MS); },
  };
};

// Store buffers per fund (key: `${exchange}::${pair}`)
const chartBuffers = new Map();

const bufferKey = (exchange, pair) => {
  if (pair) return fundKey(exchange, pair);
  // Lazy require to avoid circular deps
  const { getDefaultPair } = require('../config/config-utils');
  return fundKey(exchange, getDefaultPair(exchange) || 'default');
};

/**
 * Get or create chart data buffer for a fund (exchange + pair).
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {Object} Chart data buffer
 */
const getChartDataBuffer = (exchange, pair) => {
  const key = bufferKey(exchange, pair);
  if (!chartBuffers.has(key)) {
    chartBuffers.set(key, createChartDataBuffer(exchange, pair));
  }
  return chartBuffers.get(key);
};

/**
 * Get chart data for a fund (exchange + pair).
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {Object|null} Chart data or null if no buffer exists
 */
const getChartData = (exchange, pair) => {
  const buffer = chartBuffers.get(bufferKey(exchange, pair));
  if (!buffer) return null;
  return buffer.getData();
};

/**
 * Shut down and remove the chart buffer for a fund. Call when the fund's
 * lifecycle transitions to closed so we don't accumulate dead buffers
 * (with their setInterval timers and history arrays) in memory.
 */
const removeChartDataBuffer = (exchange, pair) => {
  const key = bufferKey(exchange, pair);
  const buffer = chartBuffers.get(key);
  if (buffer) {
    buffer.shutdown();
    chartBuffers.delete(key);
  }
};

/**
 * Flush all buffers to disk (call on graceful shutdown)
 */
const shutdownAllBuffers = () => {
  for (const [key, buffer] of chartBuffers) {
    buffer.shutdown();
    const separatorIndex = key.indexOf('::');
    const exchange = separatorIndex === -1 ? key : key.slice(0, separatorIndex);
    const pair = separatorIndex === -1 ? null : key.slice(separatorIndex + 2);
    chartDataLogger.info(`📊 chart buffer flushed for ${key}`, {
      exchange,
      pair,
      flushReason: 'shutdown',
    });
  }
};

module.exports = {
  createChartDataBuffer,
  getChartDataBuffer,
  removeChartDataBuffer,
  getChartData,
  shutdownAllBuffers,
  // Restore must retire cached generations as well as their save timers.
  removeAllChartDataBuffers: () => { shutdownAllBuffers(); chartBuffers.clear(); },
  resumeAllBuffers: () => { for (const buffer of chartBuffers.values()) buffer.resume(); },
};
