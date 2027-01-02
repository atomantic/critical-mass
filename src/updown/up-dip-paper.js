// @ts-check
'use strict';

/**
 * PAPER tracker for the Up-only dip setup. Once per completed 1m candle it
 * evaluates decideUpDip and keeps a simulated book: a recommendation made at one
 * bar's close "fills" at the next bar's open, priced with the app formula, its
 * bid-ask spread (app-pricing.js) and fees. Floor / ceiling knock-outs and Saturday
 * expiry settle without a spread. It never places, modifies or cancels an order;
 * there is no exchange or app client here.
 *
 * Candles come from cryptocom-candles.js. A bar flagged `substitute` is not built from
 * the index: it feeds the indicators and can fill a pending EXIT, but opens nothing
 * and knocks out only when Coinbase touched the same bound. If Coinbase stayed
 * unknown, a floor touch is taken as the loss and a ceiling touch is not taken as the
 * gain. A missing minute is a gap: it drops a pending ENTER or ADD and keeps a pending
 * EXIT, unless the contract expired inside it.
 *
 * State lives in its own file (default data/updown/up-dip-paper.json), stamped with
 * how it was priced. A book that traded under other pricing, or that cannot be read,
 * is frozen: it evaluates the market but writes and trades nothing until it is reset
 * (the dashboard's Reset book button, which archives it first), so two kinds of P&L are never added together. An
 * optional `entryFilter` post-processes each decision (the shadow book's
 * daily-trend filter in up-dip-trend-filter.js); without it the book is the
 * plain rule. An optional `rule` replaces decideUpDip itself (the swing book's
 * swing-dip-setup.js); the main and shadow books use the default, which assumes the
 * listing when no contract is known (`assumedListing`, totalled apart).
 *
 * Two outputs, never conflated: `latest.decision` is what the PAPER BOOK does given
 * its own position and cooldown; `latest.signal` is what the rule says about the
 * market right now for someone who is flat. A held paper position turns the former
 * into HOLD for hours, so it must not stand in for the latter. The signal never
 * trades — only `decision` fills.
 */

const fs = require('node:fs');
const path = require('node:path');
const { UP_DIP_PARAMS, computeUpDipFeatures, decideUpDip, markPosition, pickContract } = require('./up-dip-setup');
const { settlementProceeds } = require('./app-order-history');
const { entryCost, exitProceeds, effectiveHalfSpread } = require('./app-pricing');
const { atomicWriteSync } = require('../storage/durable-write');

const MINUTE_MS = 60_000;
// Stay well within the 180-minute buffer so a restart can replay uncheckpointed bars.
const CHECKPOINT_INTERVAL_MS = 15 * MINUTE_MS;
const MAX_CYCLES = 500;
const MAX_EVENTS = 200;
const HIGHER_TFS = ['5m', '15m', '1h', '1d'];
/** Minutes the indicator hour may be missing before its old bars would read as recent. */
const MAX_MISSING_MINUTES = 5;
/** How this build prices a book. A book stamped otherwise is not continued. */
const PRICING = Object.freeze({ spread: true, source: 'cryptocom-index' });

const r2 = (n) => Math.round(n * 100) / 100;

/**
 * The rule a book trades: features from the candle buffers, then a decision with
 * decideUpDip's contract. The swing book (swing-dip-setup.js) supplies its own.
 * A stateful rule also has getState/setState, saved with the book; setState(null)
 * starts it over. `voided` tells it the features will be discarded.
 * @typedef {{computeFeatures: (tf: Record<string, any[]>, params: any, options?: {voided: boolean}) => any,
 *   decide: (args: any) => any, getState?: () => object, setState?: (saved: any) => void}} UpDipRule
 */
/** @type {UpDipRule} */
const UP_DIP_RULE = Object.freeze({
  computeFeatures: computeUpDipFeatures,
  // With no contract known for the week, assume the listing so the book can still trade.
  decide: (args) => decideUpDip({ ...args, pick: (price, now, params) => args.pick(price, now, params)
    ?? { ...pickContract(price, now, params), assumedListing: true } }),
});

const emptyState = () => ({ pricing: { ...PRICING }, position: null, pending: null, lastExitAt: null, lastBarTs: 0, lastClose: null, cycles: [], events: [], latest: null, lastEntrySignal: null, startedAt: null, totals: null, gaps: 0 });

/** Count and P&L of a set of closed cycles. */
const tally = (cycles) => ({ cycles: cycles.length, wins: cycles.filter(c => c.pnl > 0).length,
  losses: cycles.filter(c => c.pnl <= 0).length, pnl: r2(cycles.reduce((a, c) => a + c.pnl, 0)) });
/** Running totals over every closed cycle; `assumed` is the share on an assumed listing. */
const totalsOf = (cycles) => ({ ...tally(cycles), worst: cycles.length ? Math.min(...cycles.map(c => c.pnl)) : null,
  assumed: tally(cycles.filter(c => c.contract?.assumedListing)) });
const count = (t, pnl) => {
  t.cycles++;
  if (pnl > 0) t.wins++; else t.losses++;
  t.pnl = r2(t.pnl + pnl);
};

/** Whether anything in this book was priced. */
const hasTraded = (state) => Boolean(state.cycles?.length || state.position || state.pending || state.totals?.cycles);
const isStamped = (state) => state.pricing?.spread === PRICING.spread && state.pricing?.source === PRICING.source;

/** Summary of the newest archive of this book, or null. */
const readArchived = (archiveDir, statePath) => {
  const name = path.basename(statePath, '.json');
  try {
    const files = fs.readdirSync(archiveDir).filter(f => f.startsWith(`${name}-`) && /^\d.*\.json$/.test(f.slice(name.length + 1))).sort();
    return files.length ? JSON.parse(fs.readFileSync(path.join(archiveDir, files[files.length - 1]), 'utf8')).summary ?? null : null;
  } catch {
    return null;
  }
};

/** The open position as the book itself would have marked it. */
const summarizePosition = (state) => {
  const p = state.position;
  if (!p) return null;
  const price = state.latest?.features?.price;
  const marked = Number.isFinite(price);
  return {
    contract: p.contract, contracts: p.contracts, cost: r2(p.cost),
    markBtc: marked ? price : null,
    pnl: marked ? r2(markPosition(p, price, p.halfSpread ?? 0).pnl) : null,
    markedAt: marked ? state.latest.at : null,
  };
};

/**
 * @template {ReturnType<typeof import('../storage/async-json-writer').createAsyncJsonWriter> | undefined} [W=undefined]
 * @param {{getCandles: (tf: string) => any[], statePath: string,
 *   getHalfSpread: (range: number) => number, getHalfSpreadAsync?: (range: number) => Promise<number>, pick?: typeof pickContract | ((price: number, now: number, params: any) => any),
 *   archiveDir?: string,
 *   writeJSON: (p: string, d: any) => void,
 *   asyncJsonWriter?: W,
 *   backtestPath?: string, backtestMethod?: string,
 *   params?: typeof UP_DIP_PARAMS | import('./swing-dip-setup').SwingDipParams, logger?: {warn: Function}, onChange?: () => void,
 *   entryFilter?: (input: {tf: Record<string, any[]>, features: any, decision: any}) => {decision: any, filter: any},
 *   rule?: UpDipRule, label?: string, onCycleClosed?: (cycle: any) => void, onEvent?: (event: any) => void, flatSignal?: boolean}} deps
 */
const createUpDipPaper = ({ getCandles, statePath, getHalfSpread, getHalfSpreadAsync, pick = pickContract, archiveDir, writeJSON, asyncJsonWriter, backtestPath, backtestMethod, params = UP_DIP_PARAMS, logger, onChange, onCycleClosed, entryFilter, rule = UP_DIP_RULE, label = 'up-dip paper', onEvent, flatSignal = true }) => {
  if (typeof getHalfSpread !== 'function') throw new TypeError(`${label} needs getHalfSpread`);
  /** @type {any} */
  let state = emptyState();
  let needsReset = false;
  let resetting = false;
  let archived = null;
  let checkpointBarTs = 0;
  let dirty = false;
  let durableChange = false;
  /** What a frozen book last evaluated; never saved. */
  let frozen = { lastBarTs: 0, latest: null, lastEntrySignal: null };
  const load = () => {
    state = emptyState();
    needsReset = false;
    dirty = false;
    durableChange = false;
    frozen = { lastBarTs: 0, latest: null, lastEntrySignal: null };
    archived = archiveDir ? readArchived(archiveDir, statePath) : null;
    try {
      if (fs.existsSync(statePath)) {
        const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('not a JSON object');
        state = { ...emptyState(), pricing: null, ...saved };
        if (!isStamped(state)) {
          if (hasTraded(state)) needsReset = true;
          else {
            state.pricing = { ...PRICING };
            durableChange = true;
          }
        }
      } else durableChange = true;
    } catch (err) {
      state = emptyState();
      // Left in place: writing an empty book here would destroy the record.
      needsReset = true;
      logger?.warn?.(`⚠️ 📊 ${label} state unreadable, frozen until reset err=${err.message}`, { action: 'up-dip-load', error: err.message });
    }
    checkpointBarTs = state.lastBarTs;
    rule.setState?.(state.rule ?? null);
    // State saved before running aggregates existed: seed them from the retained cycles.
    if (!state.totals) {
      durableChange = true;
      state.totals = totalsOf(state.cycles);
    }
    // Saved before assumed listings were totalled apart; written with the next save.
    state.totals.assumed ??= totalsOf(state.cycles).assumed;
  };
  load();

  const save = () => {
    dirty = true;
    if (rule.getState) state.rule = rule.getState();
    if (asyncJsonWriter) {
      asyncJsonWriter.enqueue(statePath, state, {
        onError: (err) => {
          dirty = true;
          durableChange = true;
          logger?.warn?.(`⚠️ 📊 ${label} state save failed err=${err.message}`, { action: 'up-dip-save', error: err.message });
        },
      });
    } else {
      writeJSON(statePath, state);
    }
    checkpointBarTs = state.lastBarTs;
    dirty = false;
    durableChange = false;
  };
  const checkpointDue = () => durableChange || (dirty && state.lastBarTs - checkpointBarTs >= CHECKPOINT_INTERVAL_MS);
  const event = (e) => {
    // Fills, closes, gaps and position changes are recorded here.
    durableChange = true;
    state.events.push(e);
    onEvent?.(e);
    if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
  };
  const closePosition = (at, proceeds, reason, btc, extra = {}) => {
    const p = state.position;
    const cycle = { openedAt: p.openedAt, closedAt: at, contracts: p.contracts, cost: r2(p.cost), proceeds: r2(proceeds),
      pnl: r2(proceeds - p.cost), reason, entryBtc: p.entryPrice, exitBtc: btc, contract: p.contract, ...extra };
    state.cycles.push(cycle);
    // Running aggregates survive the MAX_CYCLES trim below, so book totals never drop history.
    const t = state.totals;
    count(t, cycle.pnl);
    if (cycle.contract.assumedListing) count(t.assumed, cycle.pnl);
    t.worst = t.worst === null ? cycle.pnl : Math.min(t.worst, cycle.pnl);
    if (state.cycles.length > MAX_CYCLES) state.cycles.splice(0, state.cycles.length - MAX_CYCLES);
    event({ at, action: 'CLOSED', reason, pnl: cycle.pnl, btc });
    state.position = null;
    state.lastExitAt = at;
    onCycleClosed?.(cycle);
  };

  /** A hole before `bar`: its knock-outs and fills cannot be replayed, so mark it visibly. */
  const recordGap = (bar, previous) => {
    const missing = Math.round((bar.timestamp - previous) / MINUTE_MS) - 1;
    const pending = state.pending?.action ?? null;
    const kept = pending === 'EXIT';
    state.gaps = (state.gaps || 0) + 1;
    event({ at: bar.timestamp, action: 'GAP', missingBars: missing, from: previous + MINUTE_MS, to: bar.timestamp - MINUTE_MS,
      droppedPending: kept ? null : pending, keptPending: kept ? pending : null, openPosition: !!state.position });
    logger?.warn?.(`⚠️ 📊 ${label} candle gap: ${missing} bars missing`, { action: 'up-dip-gap', missingBars: missing });
    // An entry decided before the hole is stale; leaving a position open because of one is worse.
    if (!kept) state.pending = null;
  };

  const fillPending = (bar, halfSpread) => {
    const pending = state.pending;
    if (!pending) return;
    durableChange = true; // A consumed pending order can leave no fill or event.
    state.pending = null;
    const px = bar.open;
    const p = state.position;
    if (pending.action === 'EXIT') {
      if (p) closePosition(bar.timestamp, exitProceeds(px, p.contract, effectiveHalfSpread(p, halfSpread), p.contracts), 'exit', px);
      return;
    }
    if (bar.substitute) {
      event({ at: bar.timestamp, action: 'DROPPED', pending: pending.action, reason: 'no index data to price the fill' });
      return;
    }
    if (pending.action === 'ENTER' && !p && px > pending.contract.floor && px + halfSpread < pending.contract.ceiling) {
      state.position = { contract: pending.contract, contracts: 1, cost: entryCost(px, pending.contract, halfSpread), lastFillPrice: px, entryPrice: px, openedAt: bar.timestamp, halfSpread };
      event({ at: bar.timestamp, action: 'FILLED_ENTER', btc: px, cost: r2(state.position.cost), halfSpread });
    } else if (pending.action === 'ADD' && p && px > p.contract.floor && px + halfSpread < p.contract.ceiling) {
      const add = entryCost(px, p.contract, halfSpread);
      p.cost += add; p.contracts++; p.lastFillPrice = px;
      p.halfSpread = effectiveHalfSpread(p, halfSpread);
      event({ at: bar.timestamp, action: 'FILLED_ADD', btc: px, cost: r2(add), halfSpread });
    }
  };

  /** A contract that expired inside a gap settles there: later prices cannot fill or knock it out. */
  const settleExpiredInGap = (bar, previous) => {
    const p = state.position;
    if (!p || bar.timestamp < p.contract.expiry) return;
    const { expiry } = p.contract;
    // The price at expiry was missed, so use the nearer side of the gap.
    const before = state.lastClose !== null && expiry - (previous + MINUTE_MS) <= bar.timestamp - expiry;
    const btc = before ? state.lastClose : bar.open;
    closePosition(expiry, settlementProceeds(btc, p.contract, p.contracts), 'expiry', btc, { uncertain: true });
    if (state.pending?.action !== 'ENTER') state.pending = null;
  };

  /** Knock-outs and expiry for the open position on one bar. */
  const settle = (bar) => {
    const p = state.position;
    if (!p) return;
    const now = bar.timestamp + MINUTE_MS;
    const { coinbase } = bar;
    const touched = (b, bound) => (bound === 'floor' ? b.low <= p.contract.floor : b.high >= p.contract.ceiling);
    // Floor first: when a bar spans both, assume the loss.
    for (const bound of /** @type {const} */ (['floor', 'ceiling'])) {
      const own = touched(bar, bound);
      // Part of a Coinbase minute can prove a touch but not rule one out.
      const seen = coinbase ? touched(coinbase, bound) : null;
      const other = seen === false && !coinbase.complete ? null : seen;
      if (own !== (other ?? false)) {
        const source = own ? (bar.substitute ? 'BTC_USD' : 'Crypto.com index') : 'Coinbase';
        const key = `${bound}:${source}`;
        // With Coinbase unknown nothing disagrees, unless this bar itself cannot be trusted.
        if ((other !== null || bar.substitute) && !p.mismatches?.includes(key)) {
          (p.mismatches ??= []).push(key);
          event({ at: now, action: 'TOUCH_MISMATCH', bound, touched: source, coinbaseKnown: other !== null });
        }
      }
      const assumed = bar.substitute && other === null && bound === 'floor';
      if (!own || (bar.substitute && other !== true && !assumed)) continue;
      if (bound === 'floor') closePosition(now, 0, 'knock_out_floor', p.contract.floor, { coinbaseTouched: other, ...(assumed ? { uncertain: true } : {}) });
      else closePosition(now, settlementProceeds(p.contract.ceiling, p.contract, p.contracts), 'knock_out_ceiling', p.contract.ceiling, { coinbaseTouched: other });
      return;
    }
    if (now >= p.contract.expiry) closePosition(now, settlementProceeds(bar.close, p.contract, p.contracts), 'expiry', bar.close);
  };

  /** Evaluate the rule on the newest bar: the book's own decision and the flat-market signal. */
  const evaluate = (tf, last) => {
    const now = last.timestamp + MINUTE_MS;
    // The rule's windows count bars, so across a large hole old prices would read as the last hour.
    const hour = tf['1m'].slice(-params.dropWindowMin);
    const missing = (last.timestamp - hour[0].timestamp) / MINUTE_MS + 1 - hour.length;
    // Every bar reaches the rule (a stateful rule must see them all); a hole voids the decision.
    const voided = missing > MAX_MISSING_MINUTES;
    const computed = rule.computeFeatures(tf, params, { voided });
    const features = voided ? null : computed;
    const halfSpread = getHalfSpread(params.range);
    const gate = (raw) => {
      const opens = raw.action === 'ENTER' || raw.action === 'ADD';
      const decision = last.substitute && opens ? { action: raw.action === 'ADD' ? 'HOLD' : 'STAND_ASIDE', reasons: ['waiting for index data'] } : raw;
      return entryFilter ? entryFilter({ tf, features, decision }) : { decision, filter: null };
    };
    const book = needsReset
      ? gate({ action: 'STAND_ASIDE', reasons: ['needs reset: this book was priced differently'] })
      : gate(rule.decide({ features, position: state.position, now, halfSpread, lastExitAt: state.lastExitAt, params, pick }));
    // Display only: an offline replay turns it off so its rule runs once a bar.
    const signal = flatSignal ? gate(rule.decide({ features, position: null, now, halfSpread, params, pick })).decision : null;
    return { now, features, decision: book.decision, signal, filter: book.filter,
      latest: { at: now, decision: book.decision, signal, features, ...(entryFilter ? { filter: book.filter } : {}) } };
  };
  // ENTER is usually a one-bar window; keep the last one so it can still be seen afterwards.
  const entrySignal = ({ now, features, signal }) => (signal?.action === 'ENTER' ? { at: now, btc: features?.price ?? null, contract: signal.contract, bookHeld: !needsReset && !!state.position } : null);

  /** The rule's saved state, less its bar cursor, which moves every minute. */
  const ruleSignature = () => (rule.getState ? JSON.stringify({ ...rule.getState(), lastBarTs: 0 }) : '');

  /** Process every completed 1m bar since the last step. Returns true when there was one. */
  const step = () => {
    const m1 = getCandles('1m') || [];
    const last = m1[m1.length - 1];
    if (!last || last.timestamp <= (needsReset ? frozen.lastBarTs : state.lastBarTs)) {
      // Persist a first write or pricing stamp, or retry a failed save, without waiting for a new bar.
      if (!needsReset && checkpointDue()) save();
      return false;
    }
    const tf = { '1m': m1, ...Object.fromEntries(HIGHER_TFS.map(t => [t, getCandles(t) || []])) };

    if (needsReset) {
      const result = evaluate(tf, last);
      frozen = { lastBarTs: last.timestamp, latest: result.latest, lastEntrySignal: entrySignal(result) ?? frozen.lastEntrySignal };
      onChange?.();
      return true;
    }

    dirty = true;
    if (state.startedAt == null) {
      state.startedAt = last.timestamp;
      durableChange = true;
    }
    // Replay every bar still in the buffer since the last step (normally one), in order, so
    // fills, knock-outs and expiry in a restart gap are priced on their own bars.
    const halfSpread = getHalfSpread(params.range);
    for (const bar of m1.filter(c => c.timestamp > state.lastBarTs)) {
      if (state.lastBarTs > 0 && bar.timestamp - state.lastBarTs > MINUTE_MS) {
        settleExpiredInGap(bar, state.lastBarTs);
        recordGap(bar, state.lastBarTs);
      }
      fillPending(bar, halfSpread);
      settle(bar);
      state.lastBarTs = bar.timestamp;
      state.lastClose = bar.close;
    }
    // Decide on the newest bar with the full buffers.
    const ruleBefore = ruleSignature();
    const result = evaluate(tf, last);
    // An armed setup or a spent cooldown must survive a restart before the next checkpoint.
    if (ruleSignature() !== ruleBefore) durableChange = true;
    const { now, features, decision } = result;
    const prev = state.latest?.decision?.action;
    state.latest = result.latest;
    const nextEntrySignal = entrySignal(result);
    if (nextEntrySignal) {
      state.lastEntrySignal = nextEntrySignal;
      durableChange = true;
    }
    if (['ENTER', 'ADD', 'EXIT'].includes(decision.action)) {
      state.pending = decision;
      event({ at: now, action: decision.action, btc: features?.price ?? null, reasons: decision.reasons, expected: decision.expected ?? null });
    } else if (decision.action !== prev) {
      event({ at: now, action: decision.action, btc: features?.price ?? null, reasons: decision.reasons.slice(0, 2) });
    }
    if (checkpointDue()) save();
    onChange?.();
    return true;
  };

  let backtestCache = null;
  const parseBacktestSummary = (raw) => {
    const r = JSON.parse(raw);
    // An older methodology must say so, so the dashboard offers the regeneration command instead of hiding the report.
    if (backtestMethod && r.method !== backtestMethod) {
      return { stale: 'method' };
    }
    // A report priced without the spread must not sit beside a book that charges it.
    if (PRICING.spread && !(r.spread > 0)) {
      return { stale: 'pricing' };
    }
    const pick = (s) => s && ({ cycles: s.cycles, winRate: s.winRate, pnl: s.pnl, worst: s.worst, maxDrawdown: s.maxDrawdown,
      adamEntries: s.adamEntries, adamEntriesWithSignal: s.adamEntriesWithSignal });
    return { from: r.from, split: r.split, to: r.to, spread: r.spread, listing: r.listing ?? null, train: pick(r.defaults?.train), test: pick(r.defaults?.test) };
  };

  const readBacktest = () => {
    if (!backtestPath) return null;
    try {
      const stat = fs.statSync(backtestPath, { throwIfNoEntry: false });
      if (!stat) {
        backtestCache = null;
        return null;
      }
      const signature = `${stat.size}:${stat.mtimeMs}`;
      if (backtestCache?.signature === signature) return backtestCache.summary;
      const summary = parseBacktestSummary(fs.readFileSync(backtestPath, 'utf8'));
      backtestCache = { signature, summary };
      return summary;
    } catch {
      backtestCache = null;
      return null;
    }
  };

  const readBacktestAsync = async () => {
    if (!backtestPath) return null;
    try {
      const stat = await fs.promises.stat(backtestPath);
      const signature = `${stat.size}:${stat.mtimeMs}`;
      if (backtestCache?.signature === signature) return backtestCache.summary;
      const raw = await fs.promises.readFile(backtestPath, 'utf8');
      const summary = parseBacktestSummary(raw);
      backtestCache = { signature, summary };
      return summary;
    } catch {
      backtestCache = null;
      return null;
    }
  };

  /** The open position, unrounded and without building a status (offline replay). */
  const getPosition = () => state.position;

  const buildStatus = (backtest, precomputedSpread) => {
    const { latest, lastEntrySignal } = needsReset ? frozen : state;
    // A frozen book settles nothing, so a live mark could show a contract recovering from a knock-out.
    const price = (needsReset ? state.latest : latest)?.features?.price;
    const cycles = state.cycles;
    const t = state.totals;
    // A frozen book keeps the pricing it was recorded with, which had no spread.
    const markSpread = () => (needsReset ? 0 : (precomputedSpread ?? getHalfSpread(params.range)));
    return {
      paperOnly: true,
      params,
      needsReset,
      frozenAt: needsReset && state.lastBarTs ? state.lastBarTs + MINUTE_MS : null,
      pricing: state.pricing,
      archived,
      ...(entryFilter ? { filter: latest?.filter ?? null } : {}),
      startedAt: state.startedAt,
      latest,
      lastEntrySignal,
      pending: state.pending ? { action: state.pending.action } : null,
      position: state.position ? { ...state.position, cost: r2(state.position.cost),
        ...(price ? { markBtc: price, pnl: r2(markPosition(state.position, price, markSpread()).pnl) } : {}) } : null,
      summary: { cycles: t.cycles, wins: t.wins, losses: t.losses, pnl: t.pnl, worst: t.worst, gaps: state.gaps || 0,
        assumed: { ...t.assumed }, listed: { cycles: t.cycles - t.assumed.cycles, wins: t.wins - t.assumed.wins,
          losses: t.losses - t.assumed.losses, pnl: r2(t.pnl - t.assumed.pnl) } },
      cycles: cycles.slice(-50).reverse(),
      events: state.events.slice(-30).reverse(),
      backtest,
    };
  };

  const getStatus = () => buildStatus(readBacktest(), undefined);

  const getStatusAsync = async () => {
    const needSpread = Boolean(state.position && !needsReset && getHalfSpreadAsync);
    const [backtest, spread] = await Promise.all([
      readBacktestAsync(),
      needSpread && getHalfSpreadAsync ? getHalfSpreadAsync(params.range) : undefined,
    ]);
    return buildStatus(backtest, spread);
  };

  /** Poll for newly completed 1m bars every intervalMs; returns a stop function. */
  let timer = null;
  const halt = () => {
    if (timer) clearInterval(timer);
    timer = null;
    if (dirty) save();
  };
  const stop = () => {
    halt();
    if (asyncJsonWriter) return asyncJsonWriter.flush(statePath);
  };
  const start = (intervalMs = 15_000) => {
    halt();
    const run = () => {
      try { step(); } catch (err) { logger?.warn?.(`⚠️ 📊 ${label} step failed err=${err.message}`, { action: 'up-dip-step', error: err.message }); }
    };
    timer = setInterval(run, intervalMs);
    timer.unref?.();
    run();
    return stop;
  };

  /**
   * Archive the whole book, open position and mark included, then start it empty and
   * resume trading. The archive is written exclusively first, so a failed write
   * changes nothing. A frozen book archives the bytes on disk (an unreadable file is
   * kept raw), because its in-memory state is only what it last evaluated.
   * @param {{now?: number}} [options]
   * @returns {W extends undefined ? {archivePath: string, summary: Object} : Promise<{archivePath: string, summary: Object}>}
   */
  const reset = ({ now = Date.now() } = {}) => {
    if (!archiveDir) throw new Error(`${label} has no archive directory`);
    if (resetting) throw Object.assign(new Error(`The ${label} book is already resetting`), { code: 'UPDOWN_RESET_BUSY' });
    resetting = true;
    const performReset = () => {
      let raw = null;
      /** @type {any} */
      let snapshot = state;
      if (needsReset) {
        // A file that cannot be read cannot be archived, and the save below would replace it: refuse.
        try { raw = fs.readFileSync(statePath, 'utf8'); } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw);
            snapshot = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
          } catch { snapshot = null; }
        }
      }
      const book = path.basename(statePath, '.json');
      const pnls = (snapshot?.cycles || []).map((/** @type {any} */ c) => c.pnl);
      const summary = snapshot
        ? {
            book, archivedAt: now, pricing: snapshot.pricing ?? null,
            closedCycles: snapshot.totals?.cycles ?? pnls.length,
            wins: snapshot.totals?.wins ?? pnls.filter((/** @type {number} */ p) => p > 0).length,
            pnl: snapshot.totals?.pnl ?? r2(pnls.reduce((/** @type {number} */ a, /** @type {number} */ b) => a + b, 0)),
            openPosition: summarizePosition(snapshot),
          }
        : { book, archivedAt: now, unreadable: true };
      const archivePath = path.join(archiveDir, `${book}-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`);
      fs.mkdirSync(archiveDir, { recursive: true });
      atomicWriteSync(archivePath, JSON.stringify(snapshot ? { summary, state: snapshot } : { summary, raw }, null, 2), { exclusive: true });
      state = { ...emptyState(), totals: totalsOf([]) };
      needsReset = false;
      rule.setState?.(null);
      frozen = { lastBarTs: 0, latest: null, lastEntrySignal: null };
      archived = summary;
      durableChange = true; // a failed save below is retried by the next step
      checkpointBarTs = 0;
      save();
      onChange?.();
      return { archivePath, summary };
    };
    if (asyncJsonWriter) {
      return /** @type {any} */ ((async () => {
        try {
          await asyncJsonWriter.flush(statePath);
          const result = performReset();
          await asyncJsonWriter.flush(statePath);
          return result;
        } finally {
          resetting = false;
        }
      })());
    }
    try { return /** @type {any} */ (performReset()); }
    finally { resetting = false; }
  };

  /** Re-read the state file (after a restore) so in-memory state never overwrites it. */
  const reload = () => { load(); };

  return { step, getStatus, getStatusAsync, getPosition, start, stop, reload, reset, isRunning: () => timer !== null };
};

module.exports = { createUpDipPaper, UP_DIP_RULE };
