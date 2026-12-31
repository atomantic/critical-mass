// @ts-check
'use strict';

/**
 * The operator's own Up contract, entered by hand from the app, with the Up dip
 * exit rule applied to it. The paper book (up-dip-paper.js) only follows its own
 * simulated entry, so it cannot say when to close a real one.
 *
 * Advice only: there is no exchange or app client here. P&L is what closing now would
 * pay after the app's spread; the entered cost is the operator's real one. Which price
 * the app knocks out on is not established, so a floor or ceiling touch on either
 * Coinbase or the Crypto.com index is reported as "check the app", not a settlement.
 * ADD is never recommended (docs/updown-up-dip-setup.md: repeat entries lost money
 * on held-out data).
 *
 * The file is re-read on every call, so a backup restore needs no reload hook.
 */

const fs = require('fs');
const path = require('path');
const { quarantineIfUnreadable } = require('../storage/state-file-quarantine');
const { UP_DIP_PARAMS, decideUpDip, markPosition, nextExpiryMs } = require('./up-dip-setup');
const { FEE_PER_CONTRACT, maxPayoutForRange } = require('./app-order-history');
const { parseFiniteNumber } = require('./vision-client');
const { round2 } = require('../value-guards');
const { TIMEFRAMES } = require('../storage/candle-aggregator');

const MINUTE_MS = 60_000;
/** The paper book evaluates every completed 1m bar; older features mean the feed stalled. */
const STALE_MS = 3 * MINUTE_MS;
/** Only these ranges' payouts were verified against app fills. */
const RANGES = [500, 2000];
const COINBASE_TOUCH_TFS = ['1m', '15m', '1h'];
const BOUNDS = /** @type {const} */ (['floor', 'ceiling']);
/** No ADD advice, whatever the paper book's maxContracts is. */
const PARAMS = /** @type {any} */ (Object.freeze({ ...UP_DIP_PARAMS, maxContracts: 0 }));

/**
 * @param {any} body
 * @param {number} now
 * @returns {{error: string} | {held: any}}
 */
const parseHeld = (body, now) => {
  const floor = parseFiniteNumber(body?.floor);
  const ceiling = parseFiniteNumber(body?.ceiling);
  const contracts = parseFiniteNumber(body?.contracts);
  const cost = parseFiniteNumber(body?.cost);
  if (!(floor > 0)) return { error: 'floor must be a positive number' };
  const range = ceiling - floor;
  if (!RANGES.includes(range)) return { error: `ceiling must be ${RANGES.join(' or ')} above the floor` };
  if (!(Number.isInteger(contracts) && contracts >= 1)) return { error: 'contracts must be a whole number of at least 1' };
  if (!(cost > 0)) return { error: 'cost must be a positive number' };
  const expiry = nextExpiryMs(now); // every imported app trade used the next Saturday expiry
  if (body?.expiry != null) {
    // Screenshot countdowns estimate the time to the nearest minute and can
    // be captured before analysis. Match the weekly date, then use the
    // canonical exchange expiry for exit advice.
    const expiryDay = (ms) => Math.floor(ms / 86_400_000);
    if (expiryDay(parseFiniteNumber(body.expiry)) !== expiryDay(expiry)) {
      return { error: 'Contract expiry date must match the upcoming Saturday expiry' };
    }
  }
  const maxPayout = maxPayoutForRange(range);
  // The BTC price this cost implies: catches a per-contract cost entered as a total, or a wrong floor.
  const entryPrice = floor + (cost / contracts - FEE_PER_CONTRACT) * range / maxPayout;
  if (entryPrice <= floor || entryPrice >= ceiling) {
    return { error: `total cost ${cost} for ${contracts} contract(s) implies BTC at ${Math.round(entryPrice)}, outside ${floor}–${ceiling}` };
  }
  return { held: {
    contract: { floor, ceiling, range, maxPayout, expiry, expiryDate: new Date(expiry).toISOString().slice(0, 10) },
    contracts, cost, entryPrice: round2(entryPrice), lastFillPrice: entryPrice, openedAt: now,
  } };
};

/**
 * @param {{statePath: string, readJSON: (p: string, d: any) => any, writeJSON: (p: string, d: any) => void,
 *   asyncJsonWriter?: ReturnType<typeof import('../storage/async-json-writer').createAsyncJsonWriter>,
 *   getCandles: (tf: string) => any[], getCoinbaseCandles?: (tf: string) => any[], getHalfSpread: (range: number) => number,
 *   getHalfSpreadAsync?: (range: number) => Promise<number>,
 *   clock?: () => number, onChange?: () => void, logger?: {warn: Function, error: Function}}} deps  `getCandles` is the Crypto.com index source
 */
const createUpDipHeld = ({ statePath, readJSON, writeJSON, asyncJsonWriter, getCandles, getCoinbaseCandles = () => [], getHalfSpread, getHalfSpreadAsync, clock = Date.now, onChange, logger = { warn: () => {}, error: () => {} } }) => {
  if (typeof getHalfSpread !== 'function') throw new TypeError('the operator contract needs getHalfSpread');
  /** @type {{signature: string, held: any} | null} */
  let cache = null;
  let hasPendingWrite = false;
  let writeGen = 0;
  /** @type {string | null} */
  let lastLoggedCorruptSig = null;
  /** @type {any} */
  let pendingHeld = null;
  const read = () => {
    if (asyncJsonWriter && hasPendingWrite) {
      if (asyncJsonWriter.isPending(statePath)) return pendingHeld;
      hasPendingWrite = false;
      pendingHeld = null;
    }
    if (quarantineIfUnreadable(statePath, logger)) {
      cache = null;
      lastLoggedCorruptSig = null;
      return null;
    }
    return readJSON(statePath, null)?.held ?? null;
  };
  /** @param {fs.BigIntStats} stat */
  const fileSignature = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  /** @param {boolean} [retried] */
  const readAsync = async (retried = false) => {
    if (asyncJsonWriter && hasPendingWrite) {
      if (asyncJsonWriter.isPending(statePath)) return pendingHeld;
      hasPendingWrite = false;
      pendingHeld = null;
    }
    const startGen = writeGen;
    let stat;
    try { stat = await fs.promises.stat(statePath, { bigint: true }); }
    catch (err) {
      if (err?.code === 'ENOENT') {
        if (writeGen !== startGen && !retried) return readAsync(true);
        if (writeGen === startGen) { cache = null; lastLoggedCorruptSig = null; }
        return null;
      }
      throw err;
    }
    const signature = fileSignature(stat);
    if (cache?.signature === signature && writeGen === startGen) return cache.held;
    let raw;
    try { raw = await fs.promises.readFile(statePath, 'utf8'); }
    catch (err) {
      if (err?.code === 'ENOENT') return !retried ? readAsync(true) : null;
      throw err;
    }
    if (asyncJsonWriter && hasPendingWrite && asyncJsonWriter.isPending(statePath)) return pendingHeld;
    let afterStat;
    try { afterStat = await fs.promises.stat(statePath, { bigint: true }); }
    catch (err) {
      if (err?.code === 'ENOENT') return !retried ? readAsync(true) : null;
      throw err;
    }
    const unchanged = fileSignature(afterStat) === signature && writeGen === startGen;
    let parsed;
    let reason = null;
    try {
      parsed = JSON.parse(raw);
      if (!(parsed && typeof parsed === 'object' && !Array.isArray(parsed))) reason = 'not a JSON object';
    } catch (err) { reason = err.message; }
    if (reason !== null) {
      if (!unchanged && !retried) return readAsync(true);
      if (writeGen === startGen) cache = null;
      if (lastLoggedCorruptSig !== signature) {
        lastLoggedCorruptSig = signature;
        logger.error(`❌ ${path.basename(statePath)} is unreadable (${reason}); leaving file untouched on read-only async GET and using defaults`, { filePath: statePath, error: reason });
      }
      return null;
    }
    const held = parsed?.held ?? null;
    if (unchanged) { cache = { signature, held }; lastLoggedCorruptSig = null; }
    else if (!retried) return readAsync(true);
    return held;
  };
  const write = (held) => {
    writeGen++;
    cache = null;
    lastLoggedCorruptSig = null;
    if (asyncJsonWriter) {
      hasPendingWrite = true;
      pendingHeld = held;
      asyncJsonWriter.enqueue(statePath, { held });
    } else {
      writeJSON(statePath, { held });
    }
    onChange?.();
  };
  const flush = () => (asyncJsonWriter ? asyncJsonWriter.flush(statePath) : Promise.resolve());

  /** The first bound these bars touched since the fill, floor before ceiling. */
  const touchedBy = (held, bars, tf) => {
    // The OHLC cannot order a 1m opening-bar touch relative to the fill, so surface it
    // as a possible touch for the operator to verify. A coarser bar that opened before
    // the fill mostly holds pre-entry action (Up-dip buys dips), and would flag a stale
    // wick for its whole retention, so those count only from the first bar after the fill.
    const since = bars.filter(c => tf === '1m' ? c.timestamp + TIMEFRAMES[tf].intervalMs > held.openedAt : c.timestamp >= held.openedAt);
    return BOUNDS.find(bound => since.some(c => (bound === 'floor' ? c.low <= held.contract.floor : c.high >= held.contract.ceiling))) ?? null;
  };
  const pickTouch = (stored, live) => (stored === 'floor' || live === 'floor' ? 'floor' : live ?? stored ?? null);
  const coinbaseTouch = (held) => pickTouch(
    held.coinbaseTouched,
    BOUNDS.find(bound => COINBASE_TOUCH_TFS.some(tf => touchedBy(held, getCoinbaseCandles(tf) || [], tf) === bound)) ?? null,
  );
  // Higher index timeframes and substitutes are built from BTC_USD trades, whose wicks
  // the index never saw, so only its own 1m bars count.
  const indexTouch = (held) => pickTouch(
    held.indexTouched,
    touchedBy(held, (getCandles('1m') || []).filter(c => !c.substitute), '1m'),
  );

  /** Which bound was touched, and by whom. */
  const touched = (held) => {
    const coinbase = coinbaseTouch(held);
    const index = indexTouch(held);
    const bound = BOUNDS.find(b => b === coinbase || b === index);
    if (!bound) return null;
    const both = coinbase === bound && index === bound;
    return { bound, source: both ? 'Both' : coinbase === bound ? 'Coinbase' : 'Crypto.com index' };
  };

  /** Remember index and Coinbase touches: 1m buffers hold only three hours (opening-bar touches are 1m-only). */
  const observe = () => {
    const held = read();
    if (!held || (held.indexTouched === 'floor' && held.coinbaseTouched === 'floor') || clock() >= held.contract.expiry) return;
    const indexTouched = held.indexTouched === 'floor' ? 'floor' : indexTouch(held);
    const coinbaseTouched = held.coinbaseTouched === 'floor' ? 'floor' : coinbaseTouch(held);
    const updated = {
      ...held,
      ...(indexTouched ? { indexTouched } : {}),
      ...(coinbaseTouched ? { coinbaseTouched } : {}),
    };
    if (updated.indexTouched !== held.indexTouched || updated.coinbaseTouched !== held.coinbaseTouched) {
      write(updated);
    }
  };

  const decide = (held, latest, now, halfSpread) => {
    if (now >= held.contract.expiry) return { action: 'EXPIRED', reasons: ['contract has expired: clear it'] };
    const touch = touched(held);
    if (touch) return { action: 'CHECK_APP', reasons: [`${touch.source} touched the ${touch.bound} since this fill: the app may have knocked it out`] };
    if (!latest?.features || now - latest.at > STALE_MS) return { action: 'STALE', reasons: ['no fresh candles: no exit advice'] };
    return decideUpDip({ features: latest.features, position: held, now, halfSpread, params: PARAMS });
  };

  const buildStatus = (held, latest, halfSpread) => {
    if (!held) return null;
    const decision = decide(held, latest, clock(), halfSpread);
    const live = decision.action === 'HOLD' || decision.action === 'EXIT';
    const pnl = (h) => (live ? round2(markPosition(held, latest.features.price, h).pnl) : null);
    return { ...held, decision, halfSpread, pnl: pnl(halfSpread), pnlBeforeSpread: pnl(0) };
  };

  /** @param {any} latest the paper book's latest evaluation ({at, features}) */
  const getStatus = (latest) => {
    const held = read();
    if (!held) return null;
    return buildStatus(held, latest, getHalfSpread(held.contract.range));
  };

  /** @param {any} latest the paper book's latest evaluation ({at, features}) */
  const getStatusAsync = async (latest) => {
    const held = await readAsync();
    if (!held) return null;
    const halfSpread = getHalfSpreadAsync ? await getHalfSpreadAsync(held.contract.range) : getHalfSpread(held.contract.range);
    return buildStatus(held, latest, halfSpread);
  };

  /** @returns {{error?: string}} */
  const set = (body) => {
    const parsed = parseHeld(body, clock());
    if ('error' in parsed) return parsed;
    write(parsed.held);
    return {};
  };

  /**
   * Clear the tracked contract. When `expectedOpenedAt` is provided, refuse to
   * clear if the currently stored contract has a different `openedAt`.
   * @param {unknown} [expectedOpenedAt]
   * @returns {{error?: string}}
   */
  const clear = (expectedOpenedAt) => {
    if (expectedOpenedAt !== undefined) {
      const expected = parseFiniteNumber(expectedOpenedAt);
      const current = read();
      if (!current || !Number.isFinite(expected) || current.openedAt !== expected) {
        return { error: 'that is not the currently tracked contract' };
      }
    }
    write(null);
    return {};
  };

  return { getStatus, getStatusAsync, set, observe, clear, flush };
};

module.exports = { createUpDipHeld };
