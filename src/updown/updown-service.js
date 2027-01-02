// @ts-check
/**
 * UpDown Service
 *
 * Top-level coordinator for the UpDown BTC perp-long signal dashboard.
 * Manages signal computation, state persistence, and realtime emission.
 * Candle aggregation is delegated to the shared candle-cache.
 */

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteSync } = require('../storage/durable-write');
const { createSignalEngine, scoreToSignalDynamic, resolveNoTradeZoneType, applyUpOnlyGate } = require('./signal-engine');
const { clampScoreToExistingType, preventTickCreatedSignal } = require('./signal-stability');
const { STALE_ENTRY_RESET } = require('./flush-setup');
const { createScorecard, scorecardDirFor, JOURNAL_WRITE_LABEL } = require('./scorecard');
const { archiveAndReset } = require('./source-switch');
const { createPerpBook, livePerpCosts } = require('./perp-book');
const { UPDOWN_STATE_FORMAT_VERSION } = require('../storage/persisted-payload-validation');
const { PERP_CONTRACT_SIZE_BTC, calculatePerpPnl } = require('./perp-contract');
const { compactHistoryActions } = require('../../shared/signal-actions.mjs');
const { createContextLogger } = require('../logger');
const { quarantineIfUnreadable } = require('../storage/state-file-quarantine');
const { drainPendingWrites, trackPendingWrite } = require('../storage/pending-writes');
const { TIMEFRAME_KEYS } = require('../storage/candle-aggregator');

/**
 * UpDown runs a single paper-traded BTC perp book with no exchange behind it,
 * so `module` is the only stable context; the signal/perp detail is per call.
 */
const updownLogger = createContextLogger({ module: 'updown-service' });

const STATE_FILE = 'updown-state.json';
/**
 * On-disk format revision of updown-state.json (issue #1397). A build refuses a
 * file stamped newer than it understands: running an older build over newer
 * paper-book data is unsupported (e.g. a pre-contractSizeBtc build drops that
 * field, so the next upgrade would rescale P&L a second time). A missing stamp
 * means a pre-versioning file (revision 0).
 */
const STATE_FORMAT_VERSION = UPDOWN_STATE_FORMAT_VERSION;
const SIGNAL_INTERVAL_MS = 5_000;
const TICK_THROTTLE_MS = 1_000;
const PRICE_STALE_MS = 30_000;
const TICK_SHORT_WINDOW_MS = 10_000;
const TICK_LONG_WINDOW_MS = 30_000;
const TICK_BUFFER_WINDOW_MS = 60_000;
const TICK_BUFFER_MAX_SIZE = 3_000;
const ZERO_TICK_MOMENTUM = Object.freeze({ direction: 'neutral', magnitude: 0, velocity: 0 });
/** The scorecard samples the live result only while the 5s cycle keeps it current. */
const SAMPLE_FRESH_MS = 3 * SIGNAL_INTERVAL_MS;
const MAX_SIGNAL_HISTORY = 100;
/** getStatus().candleCounts keys, in their published order. */
const CANDLE_COUNT_TIMEFRAMES = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'];
/** Each source's overlay partner: the other venue. */
const OTHER_SOURCE = { coinbase: 'cryptocom', cryptocom: 'coinbase' };
/** How long a switch lets in-flight journal appends finish before it archives the journal. */
const JOURNAL_DRAIN_MS = 5_000;

/** @param {string} message @param {string} code */
const codedError = (message, code) => Object.assign(new Error(message), { code });

const isFreshPrice = (price, lastTickAt, now = Date.now(), maxAgeMs = PRICE_STALE_MS) =>
  Number.isFinite(price) && price > 0 && Number.isFinite(lastTickAt) &&
  lastTickAt > 0 && now - lastTickAt >= 0 && now - lastTickAt <= maxAgeMs;

/**
 * Project per-timeframe signal data down to the compact subset consumed by the
 * admin UI (TimeframeGrid, SignalBanner, PriceChart) without mutating the
 * in-process signal engine result.
 * @param {Record<string, any> | null | undefined} timeframes
 * @returns {Record<string, any>}
 */
const projectTimeframesForWire = (timeframes) => {
  if (!timeframes || typeof timeframes !== 'object') return {};
  /** @type {Record<string, any>} */
  const projected = {};
  for (const [tf, entry] of Object.entries(timeframes)) {
    if (!entry || typeof entry !== 'object') {
      projected[tf] = entry ?? null;
      continue;
    }
    const ind = entry.indicators;
    projected[tf] = {
      score: entry.score,
      candleCount: entry.candleCount,
      indicators: {
        volumeSurge: ind?.volumeSurge != null
          ? { surgeRatio: ind.volumeSurge.surgeRatio }
          : null,
        divergence: ind?.divergence != null
          ? { type: ind.divergence.type, strength: ind.divergence.strength }
          : null,
        momentum: ind?.momentum != null
          ? { acceleration: ind.momentum.acceleration, direction: ind.momentum.direction }
          : null,
      },
    };
  }
  return projected;
};

/**
 * Compute tick-level momentum over fixed elapsed time windows (10s short / 30s long),
 * independent of feed tick rate. Returns neutral/0 when the buffer is stale or sparse.
 * @param {Array<{price: number, timestamp: number}>} ticks
 * @param {number} [now]
 * @returns {{direction: string, magnitude: number, velocity: number}}
 */
const computeTickMomentum = (ticks, now = Date.now()) => {
  if (!ticks || ticks.length < 3) return { ...ZERO_TICK_MOMENTUM };

  const latest = ticks[ticks.length - 1];
  if (!Number.isFinite(latest?.timestamp) || now - latest.timestamp > TICK_SHORT_WINDOW_MS) {
    return { ...ZERO_TICK_MOMENTUM };
  }

  const shortCutoff = now - TICK_SHORT_WINDOW_MS;
  const longCutoff = now - TICK_LONG_WINDOW_MS;

  let shortFirst = null;
  let longFirst = null;
  let shortCount = 0;
  let longCount = 0;
  for (let i = ticks.length - 1; i >= 0; i--) {
    const tick = ticks[i];
    if (!Number.isFinite(tick?.timestamp)) continue;
    if (tick.timestamp < longCutoff) break;
    longFirst = tick;
    longCount++;
    if (tick.timestamp >= shortCutoff) {
      shortFirst = tick;
      shortCount++;
    }
  }

  if (shortCount < 2 || longCount < 2 || !shortFirst || !longFirst) {
    return { ...ZERO_TICK_MOMENTUM };
  }

  const shortDir = latest.price - shortFirst.price;
  const longDir = latest.price - longFirst.price;

  const magnitude = Math.abs(shortDir) / (shortFirst.price || 1) * 10000; // basis points
  const timeDelta = (latest.timestamp - shortFirst.timestamp) / 1000;
  const velocity = timeDelta > 0 ? shortDir / timeDelta : 0;

  let direction = 'neutral';
  if (shortDir > 0 && longDir > 0) direction = 'up';
  else if (shortDir < 0 && longDir < 0) direction = 'down';

  return {
    direction,
    magnitude: Math.round(magnitude * 100) / 100,
    velocity: Math.round(velocity * 100) / 100,
  };
};

/**
 * Adjust the composite score while preserving the engine's multi-factor confidence.
 * Transient ticks cannot create or cancel a direction.
 */
const applyTickMomentumAdjustment = (result, tickMomentum, position) => {
  // A flush-setup BUY is a rule decision with its own exit, not a composite
  // score: a tick-damped score must not flip it to SELL (= CLOSE).
  if (result.source === 'flush-setup') return;
  // Nor may ticks end a held composite long: its exits are the hold rule's.
  if (result.source === 'composite-hold') return;
  const typeBeforeTick = result.type;
  if (Math.abs(result.score) >= 5 && tickMomentum.magnitude > 0) {
    const scoreDir = result.score > 0 ? 'up' : 'down';
    let adjusted = result.score;
    if (tickMomentum.direction === scoreDir) {
      const boostFactor = 1 + 0.25 * Math.min(1, tickMomentum.magnitude / 20);
      adjusted = Math.round(result.score * boostFactor * 100) / 100;
    } else if (tickMomentum.direction !== 'neutral') {
      const dampFactor = 1 - 0.15 * Math.min(1, tickMomentum.magnitude / 20);
      adjusted = Math.round(result.score * dampFactor * 100) / 100;
    }
    const atrRatio = result.volatility?.ratio ?? 1;
    result.score = clampScoreToExistingType(typeBeforeTick, result.score, adjusted, atrRatio);
    const adjustedRaw = scoreToSignalDynamic(result.score, atrRatio);
    const gated = applyUpOnlyGate(adjustedRaw, result.trendGate?.open !== false, position);
    const candidate = resolveNoTradeZoneType(gated, result.noTradeZone, position);
    result.type = preventTickCreatedSignal(typeBeforeTick, candidate);
  }
};

/** @typedef {ReturnType<typeof createSignalEngine>} SignalEngine */
/** @typedef {ReturnType<SignalEngine['computeSignals']>} EngineSignal */
/**
 * @typedef {Pick<EngineSignal, 'type'|'score'|'confidence'|'timestamp'|'timeframes'>
 *   & Partial<Omit<EngineSignal, 'volatility'|'trendFilter'|'trendGate'>>
 *   & {volatility?: Pick<EngineSignal['volatility'], 'ratio'> & Partial<EngineSignal['volatility']>,
 *      trendFilter?: Pick<EngineSignal['trendFilter'], 'trendBias'> & Partial<EngineSignal['trendFilter']>,
 *      trendGate?: Pick<EngineSignal['trendGate'], 'open'> & Partial<EngineSignal['trendGate']>}} ServiceSignal
 */
/** @typedef {ReturnType<typeof createScorecard>} Scorecard */

/**
 * Strategy hooks used by the service. Older producers can omit flush state and
 * optional signal telemetry without interrupting a tick.
 * @typedef {Pick<SignalEngine, 'setStabilityState'>
 *   & Partial<Pick<SignalEngine, 'setFlushSetupState'>>
 *   & {getFlushSetupState?: () => Partial<ReturnType<SignalEngine['getFlushSetupState']>>}
 *   & {getStabilityState: () => Partial<ReturnType<SignalEngine['getStabilityState']>>,
 *      computeSignals: (...args: Parameters<SignalEngine['computeSignals']>) => ServiceSignal}} ServiceSignalEngine
 */
/** @typedef {Omit<Scorecard, 'observePrice'|'resetHistory'> & Partial<Pick<Scorecard, 'observePrice'|'resetHistory'>>} ServiceScorecard */

/**
 * Create the UpDown service
 * @param {Object} io - realtime bus (src/gateway/realtime-bus.js)
 * @param {Object} deps
 * @param {Function} deps.readJSON - Read JSON file
 * @param {Function} deps.writeJSON - Write JSON file
 * @param {ReturnType<typeof import('../storage/async-json-writer').createAsyncJsonWriter>} [deps.asyncJsonWriter] - Coalescing async JSON writer
 * @param {string} deps.DATA_DIR - Data directory path
 * @param {{get: (name: string) => import('./price-source').PriceSource | undefined}} deps.priceSources - price-source.js
 * @param {() => string | null} deps.getPriceSource - selected source name; throws (with the reason) or returns null when the setting is unreadable
 * @param {(name: string) => void | Promise<void>} [deps.setPriceSource] - persist the selected source (config-utils setUpDownPriceSourceAsync)
 * @param {() => Record<string, any>} [deps.upDipBooks] - the Up-dip paper books by name (`main`, `shadow`, `swing`), read at reset time
 * @param {() => boolean} [deps.isMaintenanceActive] - true while a gateway backup or restore holds the maintenance lock
 * @param {string} [deps.scorecardDir] - scorecard journal directory; defaults to the one under DATA_DIR
 * @param {number} [deps.journalDrainMs] - how long a switch waits for in-flight journal appends
 * @param {(range: number) => number|undefined} [deps.getContractHalfSpread] - app quote spread
 * @param {(...args: Parameters<typeof createSignalEngine>) => ServiceSignalEngine} [deps.createSignalEngine] - signal engine factory (tests)
 * @param {(...args: Parameters<typeof createScorecard>) => ServiceScorecard} [deps.createScorecard] - scorecard factory (tests)
 * @returns {Object}
 */
const createUpDownService = (io, deps) => {
  const { readJSON, writeJSON, asyncJsonWriter, DATA_DIR, priceSources, getPriceSource, setPriceSource, scorecardDir = scorecardDirFor(DATA_DIR), isMaintenanceActive = () => false, journalDrainMs = JOURNAL_DRAIN_MS, upDipBooks = () => ({}) } = deps;
  const stateFilePath = path.join(DATA_DIR, STATE_FILE);

  const tickBuffer = []; // { price, timestamp }
  let lastPrice = 0;
  let lastTickAt = 0;

  // The selected venue, read at construction and again at start(). Null means the
  // setting is unreadable: no cycle runs, and the other venue is never a fallback.
  /** @type {import('./price-source').PriceSource | null} */
  let active = null;
  /** Why the setting can't be read, while it can't; each new reason is logged once. @type {string | null} */
  let settingError = null;
  const readActiveSource = () => {
    let name = null;
    let error = null;
    try {
      name = getPriceSource();
      if (name && !priceSources.get(name)) error = `Unknown UpDown price source ${JSON.stringify(name)}`;
    } catch (err) {
      error = err.message;
    }
    if (error && error !== settingError) {
      updownLogger.warn(`⚠️ 📊 UpDown price source setting unreadable err=${error}`, { action: 'price-source', error });
    }
    settingError = error;
    const previous = active?.name ?? null;
    active = (name && priceSources.get(name)) || null;
    // The last price belongs to the venue that produced it: never show it under another.
    if (previous && previous !== (active?.name ?? null)) {
      lastPrice = 0;
      lastTickAt = 0;
      tickBuffer.length = 0;
    }
  };
  readActiveSource();

  let lifecycleGeneration = 0;

  // The signal engine reads candles through the active source.
  const candleAdapter = {
    getCandles: (tf) => active?.getCandles(tf) ?? [],
    // Switches and restarts may replace history while keeping the same last bar.
    getSourceKey: () => `${lifecycleGeneration}:${active?.name ?? ''}`,
  };
  const signalEngineFactory = deps.createSignalEngine ?? createSignalEngine;
  const signalEngine = signalEngineFactory(candleAdapter);
  const perpBook = createPerpBook({}, livePerpCosts());
  const scorecardFactory = deps.createScorecard ?? createScorecard;
  const scorecard = scorecardFactory({
    io,
    lastPriceFn: () => isFreshPrice(lastPrice, lastTickAt) ? lastPrice : null,
    contractFn: () => contract,
    getContractHalfSpread: deps.getContractHalfSpread,
    recentTicksFn: () => tickBuffer,
    perpBook,
    scorecardDir,
    priceSource: () => active?.name ?? null,
    isSubstituteLatest: () => active?.isSubstituteLatest() ?? false,
  });

  /** @type {NodeJS.Timeout | null} */
  let signalInterval = null;
  let lastTickEmit = 0;
  /** @type {Record<string, {price: number, at: number}>} latest tick from each venue, active or not */
  let lastBySource = {};
  let lastStaleLogAt = 0;
  let lastUnseededLogAt = 0;
  let lastSourceHoldLogAt = 0;
  let lastSignal = null;
  let lastSignalResult = null;
  /** Wall-clock ms the live cycle produced lastSignalResult. */
  let lastSignalAt = 0;
  let running = false;
  let startPromise = null;
  let switching = false;
  const resettingBooks = new Set();

  // State
  /** Absent `version` is a pre-versioning contract (revision 0). @type {{expiry: number|null, target: number|null, stop: number|null, range: number|null, direction: string|null, version?: number}} */
  let contract = { expiry: null, target: null, stop: null, range: null, direction: null, version: 1 };
  let position = null;
  /** @type {Array<Object>} */
  const signalHistory = [];
  /**
   * The venue the persisted paper history was built on: the file's `priceSource`
   * ('coinbase' for a v1 or unstamped file). Null until a file is loaded or written.
   * @type {string | null}
   */
  let stateSource = null;

  /** Forget the last cycle's result: it was computed from state that is being replaced. */
  const clearLiveSignal = () => {
    lastSignal = null;
    lastSignalResult = null;
    lastSignalAt = 0;
  };

  /**
   * Load persisted state from disk
   */
  const loadState = () => {
    quarantineIfUnreadable(stateFilePath, updownLogger);
    const saved = readJSON(stateFilePath, null);
    if (Number(saved?.formatVersion) > STATE_FORMAT_VERSION) {
      throw new Error(`UpDown state at ${stateFilePath} was written by a newer build (format v${saved.formatVersion}; this build supports up to v${STATE_FORMAT_VERSION}). Running an older build over newer trading data is not supported — upgrade to the build that wrote it, or restore a backup taken before the upgrade (see UPGRADE.md).`);
    }
    stateSource = saved ? (saved.priceSource ?? 'coinbase') : null;
    // A reload is a replacement, not a merge: after a restore, fields absent from
    // the restored file must not keep pre-restore in-memory values.
    contract = { expiry: null, target: null, stop: null, range: null, direction: null };
    position = null;
    signalHistory.length = 0;
    clearLiveSignal();
    signalEngine.setStabilityState({});
    signalEngine.setFlushSetupState?.(saved?.flushSetup ?? {});
    perpBook.hydrate({});
    if (!saved) return;
    if (saved.contract) contract = { ...contract, ...saved.contract };
    if (saved.position) position = saved.position;
    if (saved.signalHistory) {
      signalHistory.length = 0;
      // Filter out only NO_TRADE_ZONE — keep NEUTRAL and all directional signals
      for (const s of saved.signalHistory) {
        if (s.type !== 'NO_TRADE_ZONE' || s.filled === true) {
          signalHistory.push(s);
        }
      }
    }
    if (saved.stability) {
      signalEngine.setStabilityState(saved.stability);
      // Continue silently from the restored published type so a restart does
      // not re-journal / re-emit the current signal as a fresh change.
      if (saved.stability.publishedType) lastSignal = saved.stability.publishedType;
    }
    if (saved.perpBook) {
      perpBook.hydrate(saved.perpBook);
    }
    // Relabel the log for the dashboard and collapse consecutive same-action
    // rows so prior OPEN/CLOSE entries are not buried under repeated HOLDs.
    // Paper P&L starts from the persisted book only.
    if (signalHistory.length > 0) {
      const compacted = compactHistoryActions(signalHistory);
      signalHistory.length = 0;
      signalHistory.push(...compacted.slice(-MAX_SIGNAL_HISTORY));
    }
    const openContracts = perpBook.contracts();
    updownLogger.info(`ℹ️ 📊 UpDown state loaded contract=${!!saved.contract} position=${!!saved.position} stability=${saved.stability?.publishedType || 'none'} perp=${openContracts} open=${perpBook.isLong()}`, {
      action: 'load-state',
      hasContract: !!saved.contract,
      hasPosition: !!saved.position,
      stability: saved.stability?.publishedType || 'none',
      contracts: openContracts,
      open: perpBook.isLong(),
    });
  };

  // Eagerly load persisted state so signal history is available even before start()
  loadState();

  /** Reload every restore-sensitive in-memory view while the service is stopped. */
  const reloadState = () => {
    loadState();
    lastBySource = {};
    readActiveSource();
    scorecard.resetHistory?.();
  };

  /**
   * Why the paper history cannot run on the selected source: the setting is
   * unreadable, or the saved state was built on the other venue. Nothing cycles
   * and nothing is saved until the setting matches (or the archive-and-switch runs).
   * @returns {null|'setting-unreadable'|'source-mismatch'}
   */
  const getSourceHold = () => {
    if (!active) return 'setting-unreadable';
    if (stateSource && stateSource !== active.name) return 'source-mismatch';
    return null;
  };

  const assertNotSwitching = () => {
    if (switching) throw codedError('A price source switch is already running', 'UPDOWN_SWITCH_BUSY');
  };
  const assertNoPaperReset = () => {
    if (resettingBooks.size) throw codedError('A paper book reset is already running; try again when it finishes', 'UPDOWN_RESET_BUSY');
  };

  /** Throw before a state change that could not be saved under the current hold. */
  const assertStateWritable = () => {
    const hold = getSourceHold();
    if (hold) {
      throw codedError(`UpDown is paused (${hold}): paper history is on ${stateSource ?? 'no source yet'}, the setting says ${active?.name ?? 'unreadable'}. State is not saved until the source is resolved.`, 'UPDOWN_HELD');
    }
  };

  /**
   * Persist current state to disk
   */
  const persistState = () => {
    assertStateWritable();
    const flushSetup = signalEngine.getFlushSetupState?.();
    const priceSource = /** @type {import('./price-source').PriceSource} */ (active).name;
    const payload = {
      formatVersion: STATE_FORMAT_VERSION,
      priceSource,
      contract,
      position,
      signalHistory: signalHistory.slice(-MAX_SIGNAL_HISTORY),
      stability: signalEngine.getStabilityState(),
      ...(flushSetup ? { flushSetup } : {}),
      perpBook: perpBook.serialize(),
    };
    if (asyncJsonWriter) {
      asyncJsonWriter.enqueue(stateFilePath, payload);
    } else {
      writeJSON(stateFilePath, payload);
    }
    stateSource = priceSource;
  };

  /**
   * Compute P&L for current position against current price
   * @returns {{pnl: number, pnlPercent: number} | null}
   */
  const computePnL = () => {
    if (!position || !isFreshPrice(lastPrice, lastTickAt)) return null;
    const entryValue = position.contracts * PERP_CONTRACT_SIZE_BTC * position.entryPrice;
    const direction = position.direction === 'up' ? 1 : -1;
    const pnl = calculatePerpPnl(position.entryPrice, lastPrice, position.contracts, direction);
    const pnlPercent = entryValue > 0 ? (pnl / entryValue) * 100 : 0;
    return { pnl: Math.round(pnl * 100) / 100, pnlPercent: Math.round(pnlPercent * 100) / 100 };
  };

  /**
   * The other venue's latest tick, for the chart overlay.
   * @returns {{source: string, price: number, at: number} | null}
   */
  const getOverlay = () => {
    const source = active ? OTHER_SOURCE[active.name] : null;
    const last = source ? lastBySource[source] : null;
    return last ? { source, ...last } : null;
  };

  /**
   * Why a running service is not cycling, or null when it is.
   * @param {number} [now]
   * @returns {null|'stale-price'|'candles-not-seeded'|'setting-unreadable'|'source-mismatch'}
   */
  const getPauseReason = (now = Date.now()) => {
    const hold = getSourceHold();
    if (hold) return hold;
    if (!isFreshPrice(lastPrice, lastTickAt, now)) return 'stale-price';
    if (!active?.isSeeded()) return 'candles-not-seeded';
    return null;
  };

  /**
   * Handle a BTC price tick. Every venue's tick feeds the overlay; only the active
   * venue's drives the price, the scorecard and the paper book.
   * @param {number|string} price - Current BTC price
   * @param {number} timestamp - Tick timestamp (ms)
   * @param {string} source - 'coinbase' or 'cryptocom'
   */
  const handlePriceTick = (price, timestamp, source) => {
    if (!running) return;
    if (!Object.hasOwn(OTHER_SOURCE, source)) return;
    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) return;
    const now = Date.now();
    lastBySource[source] = { price: numericPrice, at: now };
    if (source !== active?.name) return;
    lastPrice = numericPrice;
    lastTickAt = now;
    const tickTimestamp = Number.isFinite(Number(timestamp)) ? Number(timestamp) : now;
    scorecard.observePrice?.(numericPrice, tickTimestamp);

    // Buffer raw ticks over a bounded time window for fixed-window momentum computation
    tickBuffer.push({ price: numericPrice, timestamp: tickTimestamp });
    const pruneBefore = tickTimestamp - TICK_BUFFER_WINDOW_MS;
    let drop = 0;
    while (drop < tickBuffer.length && (tickBuffer[drop].timestamp < pruneBefore || tickBuffer.length - drop > TICK_BUFFER_MAX_SIZE)) {
      drop++;
    }
    if (drop > 0) tickBuffer.splice(0, drop);

    // Throttled tick emission to updown room (max 1/sec)
    if (now - lastTickEmit >= TICK_THROTTLE_MS) {
      lastTickEmit = now;
      const timeRemaining = contract.expiry ? Math.max(0, contract.expiry - now) : null;
      const pnl = computePnL();
      const tickMomentum = computeTickMomentum(tickBuffer, now);
      io.to('updown').emit('updown:tick', {
        price: numericPrice,
        timestamp: now,
        timeRemaining,
        pnl,
        contract: contract.expiry ? contract : null,
        tickMomentum,
        perp: perpBook.snapshot(numericPrice, { includeHistory: false }),
        priceSource: active.name,
        overlay: getOverlay(),
      });
    }
  };

  /**
   * Append an action transition (or fill) to the bounded journal, skipping
   * consecutive non-fill repeats of the same action (e.g. repeated HOLDs).
   */
  const appendSignalHistory = (result, action, price, filled) => {
    if (result.type !== 'NO_TRADE_ZONE' || filled) {
      const lastEntry = signalHistory.length > 0 ? signalHistory[signalHistory.length - 1] : null;
      const isRepeatedAction = !filled && lastEntry != null && (lastEntry.action || 'HOLD') === action;
      if (!isRepeatedAction) {
        signalHistory.push({
          type: result.type,
          action,
          filled,
          ...(result.source && result.source !== 'composite' ? { source: result.source } : {}),
          score: result.score,
          confidence: result.confidence,
          timestamp: result.timestamp,
          price,
        });
        if (signalHistory.length > MAX_SIGNAL_HISTORY) {
          signalHistory.splice(0, signalHistory.length - MAX_SIGNAL_HISTORY);
        }
      }
    }
  };

  /**
   * Run signal computation and emit results
   */
  const runSignalCycle = () => {
    const now = Date.now();
    const pauseReason = getPauseReason(now);
    if (pauseReason === 'setting-unreadable' || pauseReason === 'source-mismatch') {
      if (now - lastSourceHoldLogAt >= PRICE_STALE_MS) {
        lastSourceHoldLogAt = now;
        updownLogger.warn(`⚠️ 📊 UpDown signal cycle paused — ${pauseReason} stateSource=${stateSource} setting=${active?.name ?? 'unreadable'}`, {
          action: 'signal-cycle',
          reason: pauseReason,
          stateSource,
          priceSource: active?.name ?? null,
        });
      }
      return;
    }

    // A stale selected venue pauses: the other venue's ticks are overlay only.
    if (pauseReason === 'stale-price') {
      if (now - lastStaleLogAt >= PRICE_STALE_MS) {
        lastStaleLogAt = now;
        const age = lastTickAt > 0 ? now - lastTickAt : null;
        updownLogger.warn(`⚠️ 📊 UpDown signal cycle paused — ${active.label} BTC price stale ageMs=${age ?? 'unavailable'}`, {
          action: 'signal-cycle',
          reason: pauseReason,
          source: active.name,
          ageMs: age,
          staleAfterMs: PRICE_STALE_MS,
        });
      }
      return;
    }

    // Both venues' candles are memory-only and reseed after every gateway restart
    // or restore. Scoring empty history reads as NEUTRAL, which would close a
    // restored long and book a trade the market never produced.
    if (pauseReason === 'candles-not-seeded') {
      if (now - lastUnseededLogAt >= PRICE_STALE_MS) {
        lastUnseededLogAt = now;
        updownLogger.warn(`⚠️ 📊 UpDown signal cycle paused — ${active.label} candle history not seeded yet`, {
          action: 'signal-cycle',
          reason: pauseReason,
          source: active.name,
        });
      }
      return;
    }

    // After a skipped cycle (pause, stop, sleep) a pending signal must persist again:
    // setStabilityState keeps the published type and hold but drops the pending one.
    if (now - lastSignalAt >= 2 * SIGNAL_INTERVAL_MS) {
      signalEngine.setStabilityState(signalEngine.getStabilityState());
    }

    // Pass the held position (and any open perp book long) so NO_TRADE_ZONE
    // surfaces exit signals for both the paper book and manual tracker (issue #108 / #2816).
    const upExit = perpBook.isLong() || position?.direction === 'up';
    const downExit = position?.direction === 'down';
    const heldForSignals = upExit && downExit
      ? { direction: 'both' }
      : upExit
        ? (position?.direction === 'up' ? position : { direction: 'up' })
        : (position ?? null);
    const result = signalEngine.computeSignals(contract.expiry, heldForSignals);

    // Tick momentum confirmation — adjust composite score post-computation.
    // Must not create or cancel a published type: 5s tick boosts were shoving
    // HOLD (14.5) across the BUY line as a fake 18.3 print.
    const tickMomentum = computeTickMomentum(tickBuffer, now);
    applyTickMomentumAdjustment(result, tickMomentum, heldForSignals);

    lastSignalResult = result;
    lastSignalAt = now;

    // Paper-trade the published type against the single-lot 0.01-BTC perp book.
    // BUY while already long and NO_TRADE_ZONE while long are HOLD (no fill).
    const fillResult = lastPrice > 0
      ? perpBook.applySignal(result.type, lastPrice, result.timestamp, result.source ?? 'composite')
      : { action: perpBook.actionFor(result.type), fill: null, trade: null };
    const action = fillResult.action;
    const perpSnap = perpBook.snapshot(lastPrice, { includeHistory: false });
    if (fillResult.fill) {
      // A CLOSE reports the setup that opened the round, not the one that closed it.
      const openedBy = fillResult.trade?.openedBy ?? fillResult.fill.openedBy;
      scorecard.recordPerpFill({
        ...(openedBy ? { openedBy } : {}),
        action,
        signalType: result.type,
        price: fillResult.fill.price,
        ts: fillResult.fill.ts,
        contracts: fillResult.fill.contracts,
        side: fillResult.fill.side,
        pnl: fillResult.fill.pnl,
        trade: fillResult.trade,
        book: { contracts: perpSnap.contracts, realizedPnl: perpSnap.realizedPnl },
      });
    }

    // A fill is its own event, including a fill with an unchanged display type.
    const typeChanged = result.type !== lastSignal;
    const shouldPublishSignal = typeChanged || !!fillResult.fill;
    if (shouldPublishSignal) {
      lastSignal = result.type;
      appendSignalHistory(result, action, lastPrice, !!fillResult.fill);

      // Save the book and signal history together. Publication still proceeds on save failure.
      try {
        persistState();
      } catch (err) {
        updownLogger.error(`❌ 📊 UpDown state save failed during signal cycle err=${err.message}`, {
          action: 'persist-state',
          error: err.message,
        });
      }
    }

    if (fillResult.fill) {
      io.to('updown').emit('updown:scorecard', scorecard.getMetrics({ perp: perpSnap }));
      updownLogger.info(`ℹ️ 📊 UpDown perp ${action} contracts=${fillResult.fill.contracts} price=$${fillResult.fill.price} book=${perpSnap.contracts} realized=$${perpSnap.realizedPnl}`, {
        action,
        signalType: result.type,
        contracts: fillResult.fill.contracts,
        price: fillResult.fill.price,
        bookContracts: perpSnap.contracts,
        realizedPnl: perpSnap.realizedPnl,
      });
    }

    // Emit projected indicator data every cycle (UI-consumed timeframe fields only)
    io.to('updown').emit('updown:indicators', {
      timeframes: projectTimeframesForWire(result.timeframes),
      type: result.type,
      score: result.score,
      confidence: result.confidence,
      action,
      noTradeZone: result.noTradeZone,
      warningZone: result.warningZone,
      timestamp: result.timestamp,
      tickMomentum,
      trendFilter: result.trendFilter,
      weeklyTrend: result.weeklyTrend,
      dailySMA: result.dailySMA,
      adxRegime: result.adxRegime,
      volatility: result.volatility,
      pivotPoints: result.pivotPoints,
      confluence: result.confluence,
      trendGate: result.trendGate,
      source: result.source ?? 'composite',
      flushSetup: result.flushSetup ?? null,
      compositeHold: result.compositeHold ?? null,
      contractExpired: !!result.contractExpired,
      perp: perpSnap,
    });

    if (shouldPublishSignal) {
      // Record signal change for scorecard tracking with full in-process result
      if (typeChanged) scorecard.recordPrediction(result, 'signal_change');

      io.to('updown').emit('updown:signal', {
        type: result.type,
        action,
        filled: !!fillResult.fill,
        score: result.score,
        confidence: result.confidence,
        noTradeZone: result.noTradeZone,
        warningZone: result.warningZone,
        timestamp: result.timestamp,
      });
    }
  };

  /**
   * Start the service
   */
  const startService = async () => {
    if (running) return startPromise;
    const generation = ++lifecycleGeneration;
    loadState();

    running = true;
    io.to('updown').emit('updown:state', { running });
    lastTickAt = 0;
    lastBySource = {};
    tickBuffer.length = 0;
    readActiveSource();

    // Set lastPrice from the active source's most recent candle if available
    const candles1m = active?.getCandles('1m') ?? [];
    if (candles1m.length > 0) {
      lastPrice = candles1m[candles1m.length - 1].close;
    }

    // A mismatched or unreadable source holds: no sampler, no cycle, no save.
    // getStatus().pauseReason reports it; the archive-and-switch resolves it.
    const hold = getSourceHold();
    if (hold) {
      // The held scorecard never hydrates, so earlier figures must not stay up.
      scorecard.resetHistory?.();
      updownLogger.warn(`⚠️ 📊 UpDown paused at start reason=${hold} stateSource=${stateSource} setting=${active?.name ?? 'unreadable'}${settingError ? ` err=${settingError}` : ''}`, {
        action: 'start',
        reason: hold,
        stateSource,
        priceSource: active?.name ?? null,
        error: settingError,
      });
      return null;
    }

    // Start scorecard auto-sampling (every 60s) — awaits JSONL history hydration.
    // It journals the live cycle's own result, so every field of a sample comes
    // from one computation; a paused or stalled cycle has nothing to sample.
    startPromise = Promise.resolve(scorecard.start(() => {
      const now = Date.now();
      if (getPauseReason(now) || now - lastSignalAt > SAMPLE_FRESH_MS) return null;
      return lastSignalResult;
    })).then(() => {
      if (running && generation === lifecycleGeneration) {
        // Start live cycles only after scorecard hydration completes. Otherwise
        // a 5s cycle can journal a prediction while loadHistory is replacing
        // counters/buffers, making the new sample disappear from memory.
        signalInterval = setInterval(() => {
          try {
            runSignalCycle();
          } catch (err) {
            updownLogger.warn(`⚠️ 📊 UpDown signal cycle failed err=${err.message}`, {
              action: 'signal-cycle',
              error: err.message,
            });
          }
        }, SIGNAL_INTERVAL_MS);
        updownLogger.info('ℹ️ 📊 UpDown service started interval=5s', {
          action: 'start',
          intervalMs: SIGNAL_INTERVAL_MS,
        });
      }
    }).catch((err) => {
      if (generation === lifecycleGeneration) {
        running = false;
        io.to('updown').emit('updown:state', { running });
        if (signalInterval) {
          clearInterval(signalInterval);
          signalInterval = null;
        }
        scorecard.stop();
      }
      throw err;
    }).finally(() => {
      if (generation === lifecycleGeneration) startPromise = null;
    });
    return startPromise;
  };

  /** A switch owns the lifecycle until it restarts on the new source. */
  const start = async () => {
    if (switching) throw codedError('A price source switch is running; it restarts UpDown when it finishes', 'UPDOWN_SWITCH_BUSY');
    // startService() reloads the state file, so a save queued by a recent stop
    // must land first or the reload would bring back older state.
    if (!running && asyncJsonWriter?.isPending(stateFilePath)) {
      const generation = lifecycleGeneration;
      await asyncJsonWriter.flush(stateFilePath).catch(() => {}); // the writer reported the failure
      if (generation !== lifecycleGeneration) return startPromise; // stopped or started meanwhile
      return start();
    }
    return startService();
  };

  /**
   * Stop the service
   */
  const stop = () => {
    running = false;
    io.to('updown').emit('updown:state', { running });
    lifecycleGeneration++;
    startPromise = null;
    if (signalInterval) {
      clearInterval(signalInterval);
      signalInterval = null;
    }
    scorecard.stop();
    // A switch owns the next save. A source hold keeps the file's original stamp.
    if (!switching && !getSourceHold()) persistState();
    updownLogger.info('ℹ️ 📊 UpDown service stopped', { action: 'stop' });
    if (asyncJsonWriter) return asyncJsonWriter.flush(stateFilePath);
  };

  /**
   * Get full current status
   * @returns {Object}
   */
  const getStatus = () => {
    const latestSignal = signalHistory.length > 0 ? signalHistory[signalHistory.length - 1] : null;
    const now = Date.now();
    const priceFresh = isFreshPrice(lastPrice, lastTickAt, now);
    const visiblePrice = priceFresh ? lastPrice : null;
    const perpSnap = perpBook.snapshot(visiblePrice, { includeHistory: false });
    return {
      running,
      contract,
      position,
      lastPrice: visiblePrice,
      lastKnownPrice: lastPrice || null,
      lastTickAt: lastTickAt || null,
      priceAgeMs: lastTickAt > 0 ? Math.max(0, now - lastTickAt) : null,
      priceFresh,
      pnl: computePnL(),
      latestSignal,
      signalHistory: signalHistory.slice(-100),
      scorecard: scorecard.getMetrics({ perp: perpSnap }),
      action: perpBook.actionFor(lastSignalResult?.type ?? latestSignal?.type),
      perp: perpSnap,
      priceSource: active?.name ?? null,
      stateSource,
      settingError,
      overlay: getOverlay(),
      pauseReason: running ? getPauseReason(now) : null,
      substitutesLastHour: active?.substitutesLastHour() ?? 0,
      // Both venues, so the operator can see one is ready before switching to it.
      sourcesSeeded: {
        coinbase: Boolean(priceSources.get('coinbase')?.isSeeded()),
        cryptocom: Boolean(priceSources.get('cryptocom')?.isSeeded()),
      },
      candleCounts: Object.fromEntries(CANDLE_COUNT_TIMEFRAMES.map((tf) => [tf, candleAdapter.getCandles(tf).length])),
    };
  };

  /**
   * Lightweight source metadata for config and analysis routes.
   * @returns {{priceSource: string | null, stateSource: string | null}}
   */
  const getSourceInfo = () => ({
    priceSource: active?.name ?? null,
    stateSource,
  });

  /**
   * Lightweight health fields consumed by summarizeUpDown() without computing
   * full status, perp snapshots, scorecard metrics, or candle counts.
   * @returns {{running: boolean, priceFresh: boolean, priceAgeMs: number | null, lastPrice: number | null, pauseReason: null|'stale-price'|'candles-not-seeded'|'setting-unreadable'|'source-mismatch', latestSignal: Object | null}}
   */
  const getHealthStatus = () => {
    const latestSignal = signalHistory.length > 0 ? signalHistory[signalHistory.length - 1] : null;
    const now = Date.now();
    const priceFresh = isFreshPrice(lastPrice, lastTickAt, now);
    return {
      running,
      priceFresh,
      priceAgeMs: lastTickAt > 0 ? Math.max(0, now - lastTickAt) : null,
      lastPrice: priceFresh ? lastPrice : null,
      pauseReason: running ? getPauseReason(now) : null,
      latestSignal,
    };
  };

  /**
   * Set contract configuration
   * @param {Object} config - Contract config
   * @param {number | null} config.expiry - Expiry timestamp (ms)
   * @param {number | null} config.target - Target price
   * @param {number | null} config.stop - Stop price
   * @param {number | null} config.range - Range value
   * @param {string | null} config.direction - 'up' or 'down'
   */
  const setContract = (config) => {
    assertNotSwitching();
    assertStateWritable();
    const nextVersion = (contract.version || 0) + 1;
    contract = { ...contract, ...config, version: nextVersion };
    persistState();
    io.to('updown').emit('updown:changed', { field: 'contract' });
    updownLogger.info(`ℹ️ 📊 UpDown contract updated expiry=${contract.expiry} direction=${contract.direction}`, {
      action: 'set-contract',
      expiry: contract.expiry,
      direction: contract.direction,
    });
    return contract;
  };

  /**
   * Set position (manual entry)
   * @param {Object} pos
   * @param {number} pos.entryPrice - Entry price
   * @param {number} pos.contracts - Number of contracts
   * @param {string} pos.direction - 'up' or 'down'
   * @param {number} [pos.entryTime] - Entry timestamp
   */
  const setPosition = (pos) => {
    assertNotSwitching();
    assertStateWritable();
    position = { ...pos, entryTime: pos.entryTime || Date.now() };
    persistState();
    io.to('updown').emit('updown:changed', { field: 'position' });
    updownLogger.info(`ℹ️ 📊 UpDown position set entry=$${pos.entryPrice} contracts=${pos.contracts} direction=${pos.direction}`, {
      action: 'set-position',
      entryPrice: pos.entryPrice,
      contracts: pos.contracts,
      direction: pos.direction,
    });
  };

  /**
   * Get current trade context for enriching trade records
   * @returns {{contract: Object, position: Object|null, lastPrice: number, latestSignal: Object|null, trendFilter: Object|null, volatility: Object|null, flushSetup: Object|null, priceSource: string|null}}
   */
  const getTradeContext = () => ({
    priceSource: active?.name ?? null,
    contract: { ...contract },
    position: position ? { ...position } : null,
    lastPrice: isFreshPrice(lastPrice, lastTickAt) ? lastPrice : null,
    latestSignal: lastSignalResult ? {
      type: lastSignalResult.type,
      action: perpBook.actionFor(lastSignalResult.type),
      score: lastSignalResult.score,
      confidence: lastSignalResult.confidence,
      timestamp: lastSignalResult.timestamp,
    } : null,
    trendFilter: lastSignalResult?.trendFilter ?? null,
    volatility: lastSignalResult?.volatility ?? null,
    flushSetup: lastSignalResult?.flushSetup ?? null,
  });

  /**
   * Chart history: one venue's candles and the other venue's closes for the overlay.
   * The active source, else (setting unreadable) the paper history's stamp, else
   * Coinbase; `source` says which. The two are never mixed.
   * @param {{timeframes?: string[], includeOverlay?: boolean}} [options]
   * @returns {{source: string, candles: Record<string, Array<Object>>, overlay: {source: string, closes: Record<string, Array<{timestamp: number, close: number}>>}}}
   */
  const getCandleHistory = ({ timeframes, includeOverlay = true } = {}) => {
    const keys = timeframes ?? TIMEFRAME_KEYS;
    const fallback = stateSource && Object.hasOwn(OTHER_SOURCE, stateSource) ? stateSource : 'coinbase';
    const source = active ?? /** @type {import('./price-source').PriceSource} */ (priceSources.get(fallback));
    const otherName = OTHER_SOURCE[source.name];
    const other = /** @type {import('./price-source').PriceSource} */ (priceSources.get(otherName));
    return {
      source: source.name,
      candles: Object.fromEntries(keys.map((tf) => [tf, source.getCandles(tf)])),
      overlay: {
        source: otherName,
        closes: includeOverlay
          ? Object.fromEntries(keys.map((tf) => [tf, other.getCandles(tf).map(({ timestamp, close }) => ({ timestamp, close }))]))
          : {},
      },
    };
  };

  /**
   * BTC price at a past moment on the active source, from the finest cached timeframe that still
   * covers it (1m ≈ 3h, 1h ≈ 9 days). Null when no buffer reaches back.
   * @param {number} ts - epoch ms
   * @returns {number|null}
   */
  const getPriceAt = (ts) => {
    if (!Number.isFinite(ts)) return null;
    for (const [tf, intervalMs] of /** @type {Array<[string, number]>} */ ([['1m', 60_000], ['5m', 300_000], ['15m', 900_000], ['1h', 3_600_000]])) {
      const candle = candleAdapter.getCandles(tf).find(c => ts >= c.timestamp && ts < c.timestamp + intervalMs);
      if (candle) return candle.close;
    }
    // The forming minute is not in any completed buffer yet.
    const now = Date.now();
    if (ts >= now - 60_000 && isFreshPrice(lastPrice, lastTickAt, now)) return lastPrice;
    return null;
  };

  /**
   * Clear current position
   */
  const clearPosition = () => {
    assertNotSwitching();
    assertStateWritable();
    position = null;
    persistState();
    io.to('updown').emit('updown:changed', { field: 'position' });
    updownLogger.info('ℹ️ 📊 UpDown position cleared', { action: 'clear-position' });
  };

  /** The updown-state.json sections a switch archives and clears. */
  const paperSections = () => ({
    signalHistory: signalHistory.slice(),
    stability: signalEngine.getStabilityState(),
    flushSetup: signalEngine.getFlushSetupState?.() ?? null,
    perpBook: perpBook.serialize(),
  });

  /** Start the paper history over; the contract and position are the operator's and stay. */
  const clearPaperHistory = () => {
    signalHistory.length = 0;
    signalEngine.setStabilityState?.({});
    signalEngine.setFlushSetupState?.({});
    perpBook.hydrate({});
    clearLiveSignal();
    scorecard.resetHistory?.();
  };

  /**
   * Move UpDown to another price source in-process. The paper history built on the
   * stamped source (or the current one when nothing is stamped) is archived first,
   * then cleared, and the cycle restarts on `to`. A held mismatch resolves the same
   * way; resolving it back to the stamped source archives nothing. A failure
   * before the archive restarts the old source with nothing cleared. If saving
   * the setting fails after the archive, the old source restarts with its
   * scorecard journal already moved into the archive (nothing is lost; a retry
   * archives what accumulated since). A failure to save state after the setting
   * is saved still restarts the cycle on `to` before reporting the error.
   * @param {string} to
   * @returns {Promise<{archiveDir: string | null, summary: Object | null}>}
   */
  const switchPriceSource = async (to) => {
    if (!priceSources.get(to)) {
      throw codedError(`Unknown UpDown price source ${JSON.stringify(to)}; expected one of ${Object.keys(OTHER_SOURCE).join(', ')}`, 'UPDOWN_UNKNOWN_SOURCE');
    }
    // Checked first: mid-switch, the active and state sources are changing.
    assertNotSwitching();
    assertNoPaperReset();
    const from = stateSource ?? active?.name ?? null;
    if (to === active?.name && (from === null || from === to)) {
      throw codedError(`UpDown already prices from ${to}`, 'UPDOWN_SAME_SOURCE');
    }
    if (isMaintenanceActive()) {
      throw codedError('A gateway backup or restore is running; switch the price source when it finishes', 'UPDOWN_MAINTENANCE');
    }
    if (typeof setPriceSource !== 'function') throw new Error('UpDown price source setting cannot be saved');
    // Reserve synchronously: trackPendingWrite runs its callback on the next microtask.
    switching = true;
    const wasRunning = running;
    const restart = () => Promise.resolve(startService()).catch((err) => {
      updownLogger.error(`❌ 📊 UpDown restart after price source switch failed err=${err.message}`, { action: 'switch-source', error: err.message });
    });
    return trackPendingWrite('updown-price-source-switch', async () => {
      // Save while still running: a failed save refuses the switch with nothing
      // stopped. stop() writes nothing while switching, and a stopped service
      // may never have loaded the file, so it must not save over it.
      if (running && !getSourceHold()) persistState();
      if (asyncJsonWriter) await asyncJsonWriter.flush(stateFilePath);
      if (running) await stop();
      /** @type {{archiveDir: string | null, summary: Object | null}} */
      let archived = { archiveDir: null, summary: null };
      try {
        if (from && from !== to) {
          // Let appends already in flight land in the journal being archived; one still
          // running would write into the directory while it moves.
          const { drained } = await drainPendingWrites(journalDrainMs, (entry) => entry.label === JOURNAL_WRITE_LABEL);
          if (!drained) throw codedError('Scorecard journal writes are still running; try the switch again', 'UPDOWN_SWITCH_BUSY');
          archived = await archiveAndReset({ from, to, DATA_DIR, state: paperSections(), scorecardDir, now: Date.now() });
        }
        await setPriceSource(to);
      } catch (err) {
        updownLogger.error(`❌ 📊 UpDown price source switch failed from=${from} to=${to} err=${err.message}`, { action: 'switch-source', from, to, error: err.message, code: err.code });
        if (wasRunning) await restart();
        throw err;
      }
      if (archived.archiveDir) clearPaperHistory();
      readActiveSource();
      if (active?.name !== to) {
        if (wasRunning) await restart();
        throw new Error(`UpDown price source saved as ${to} but reads back as ${active?.name ?? 'unreadable'}`);
      }
      stateSource = to;
      try {
        persistState();
        if (asyncJsonWriter) await asyncJsonWriter.flush(stateFilePath);
      } catch (err) {
        updownLogger.error(`❌ 📊 UpDown switched to ${to} but its state could not be saved err=${err.message}`, { action: 'switch-source', from, to, error: err.message });
        if (wasRunning) await restart();
        throw new Error(`UpDown now prices from ${to}, but its state could not be saved: ${err.message}`);
      }
      updownLogger.info(`ℹ️ 📊 UpDown price source switched from=${from} to=${to} archive=${archived.archiveDir ?? 'none'}`, {
        action: 'switch-source', from, to, archiveDir: archived.archiveDir,
      });
      if (wasRunning) await restart();
      io.to('updown').emit('updown:changed', { field: 'priceSource' });
      return archived;
    }).finally(() => {
      switching = false;
    });
  };

  const PAPER_BOOKS = ['main', 'shadow', 'swing', 'perp'];

  /**
   * Archive one paper book under data/updown/archive/ and start it empty, in place.
   * Paper only: no orders. Refused under a source hold or a backup/restore, as a
   * price source switch is, so nothing is written while state is not saved.
   * @param {string} book - `main`, `shadow` or `perp`
   * @returns {{archivePath: string, summary: Object} | Promise<{archivePath: string, summary: Object}>}
   */
  const resetPaperBook = (book) => {
    if (!PAPER_BOOKS.includes(book)) {
      throw codedError(`Unknown paper book ${JSON.stringify(book)}; expected one of ${PAPER_BOOKS.join(', ')}`, 'UPDOWN_UNKNOWN_BOOK');
    }
    const paper = book === 'perp' ? null : upDipBooks()[book];
    if (book !== 'perp' && !paper) throw codedError(`The ${book} Up-dip paper book is not running`, 'UPDOWN_BOOK_UNAVAILABLE');
    assertNotSwitching();
    if (resettingBooks.has(book)) throw codedError(`The ${book} paper book is already resetting`, 'UPDOWN_RESET_BUSY');
    assertStateWritable();
    if (isMaintenanceActive()) {
      throw codedError('A gateway backup or restore is running; reset the book when it finishes', 'UPDOWN_MAINTENANCE');
    }
    // Reserve before the first flush so parallel requests cannot both archive the
    // same pre-reset snapshot. Keep the reservation until the post-reset flush too.
    resettingBooks.add(book);
    const now = Date.now();
    const finish = (/** @type {{archivePath: string, summary: Object}} */ result) => {
      updownLogger.info(`ℹ️ 📊 UpDown paper book reset book=${book} archive=${result.archivePath}`, { action: 'reset-paper-book', book, archivePath: result.archivePath });
      io.to('updown').emit(book === 'perp' ? 'updown:changed' : 'updown:up-dip', book === 'perp' ? { field: 'perpBook' } : {});
      return result;
    };
    if (book === 'perp') {
      const performPerpReset = () => {
        const serialized = perpBook.serialize();
        const summary = { book: 'perp', archivedAt: now, realizedPnl: Math.round((Number(serialized.realizedPnl) || 0) * 100) / 100, openContracts: perpBook.contracts() };
        const archiveDir = path.join(DATA_DIR, 'updown', 'archive');
        const archivePath = path.join(archiveDir, `perp-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`);
        fs.mkdirSync(archiveDir, { recursive: true });
        atomicWriteSync(archivePath, JSON.stringify({ summary, state: serialized }, null, 2), { exclusive: true });
        perpBook.hydrate({});
        // A held composite long or active flush setup would reopen the lot on the next cycle.
        // The flush tracker keeps its last bar and cooldown, so the same flush cannot re-enter.
        signalEngine.setStabilityState({});
        signalEngine.setFlushSetupState?.({ ...signalEngine.getFlushSetupState?.(), ...STALE_ENTRY_RESET });
        clearLiveSignal();
        persistState();
        return { archivePath, summary };
      };
      if (asyncJsonWriter) {
        return (async () => {
          try {
            await asyncJsonWriter.flush(stateFilePath);
            // A switch may have claimed the book while the prior save flushed.
            assertNotSwitching();
            const result = performPerpReset();
            await asyncJsonWriter.flush(stateFilePath);
            return finish(result);
          } finally {
            resettingBooks.delete(book);
          }
        })();
      }
      try { return finish(performPerpReset()); }
      finally { resettingBooks.delete(book); }
    }
    let result;
    try { result = paper.reset({ now }); }
    catch (err) { resettingBooks.delete(book); throw err; }
    if (result instanceof Promise) {
      return result.then(finish).finally(() => resettingBooks.delete(book));
    }
    try { return finish(result); }
    finally { resettingBooks.delete(book); }
  };

  return {
    start,
    stop,
    reloadState,
    handlePriceTick,
    getStatus,
    getSourceInfo,
    getHealthStatus,
    setContract,
    setPosition,
    clearPosition,
    switchPriceSource,
    isSwitching: () => switching,
    resetPaperBook,
    getTradeContext,
    getPriceAt,
    getCandleHistory,
  };
};

module.exports = {
  createUpDownService,
  isFreshPrice,
  computeTickMomentum,
  projectTimeframesForWire,
  PRICE_STALE_MS,
  TICK_SHORT_WINDOW_MS,
  TICK_LONG_WINDOW_MS,
};
