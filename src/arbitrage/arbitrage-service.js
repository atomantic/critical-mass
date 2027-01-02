// @ts-check
/**
 * Cross-pair Arbitrage Monitor service.
 *
 * Polls public order books on each enabled venue, analyzes same-venue BTC
 * cross-pair loops (cross-pair-analyzer.js), and keeps an alert history of
 * opportunity "episodes": opened once a condition holds for `confirmPolls`
 * polls, updated with the current and peak edge while it lasts, and closed
 * after it fails for `closeAfterPolls` polls.
 *
 * MONITORING ONLY. This service has no access to exchange keys or order
 * paths and never places, cancels or sizes an order.
 */

const path = require('node:path');
const crypto = require('node:crypto');
const timersPromises = require('node:timers/promises');
const { planVenue, analyzeVenue, evaluateRoute, MAX_BOOK_SKEW_MS, MAX_ROUTE_SKEW_MS } = require('./cross-pair-analyzer');
const { createVenueSources, fetchReferenceFx: defaultFetchReferenceFx, VENUE_IDS } = require('./venue-sources');
const { createContextLogger } = require('../logger');
const { createPollMonitor } = require('../gateway/poll-monitor');
const { tradeEvents } = require('../trade-events');

const arbitrageLogger = createContextLogger({ module: 'arbitrage-service' });

const STATE_FILE = 'arbitrage-state.json';
const MARKETS_TTL_MS = 60 * 60 * 1000;
const ROOM = 'arbitrage';
/**
 * Bumped with the admin page's DASHBOARD_VERSION when the API and page change
 * together, so a stale admin build can say it is stale.
 */
const ARBITRAGE_DASHBOARD_VERSION = 5;
/** Stale candidate routes re-fetched per anomalous pair before giving up for the poll. */
const MAX_CONFIRM_ROUTES = 3;
/** Maximum concurrent in-flight order-book fetches per venue when paced. */
const MAX_IN_FLIGHT_BOOKS = 4;
/** Pass-scoped reuse windows for confirmed books, derived from skew limits. */
const CONFIRM_BTC_REUSE_MS = Math.floor(MAX_BOOK_SKEW_MS / 2);
const CONFIRM_FX_REUSE_MS = Math.floor(MAX_ROUTE_SKEW_MS / 2);

/** @param {number} ms @returns {Promise<void>} */
const defaultSleep = (ms) => timersPromises.setTimeout(ms);

const fmtHome = (value, home = 'USD') => {
  if (!Number.isFinite(value)) return 'n/a';
  const amount = Math.round(value).toLocaleString('en-US');
  return home === 'USD' ? `$${amount}` : `${amount} ${home}`;
};
const fmtBps = (value) => Number.isFinite(value) ? `${value > 0 ? '+' : ''}${Math.round(value).toLocaleString('en-US')} bps` : 'n/a';

/**
 * @param {Object} io - realtime bus (src/gateway/realtime-bus.js)
 * @param {Object} deps
 * @param {import('../gateway/poll-monitor').MonitorOptions['readJSON']} deps.readJSON
 * @param {import('../gateway/poll-monitor').MonitorOptions['writeJSON']} deps.writeJSON
 * @param {import('../gateway/poll-monitor').MonitorOptions['asyncJsonWriter']} [deps.asyncJsonWriter]
 * @param {string} deps.DATA_DIR
 * @param {() => import('../gateway/poll-monitor').MonitorConfig} deps.getArbitrageConfig
 * @param {Record<string, any>} [deps.sources] - venue sources override for tests
 * @param {Function} [deps.fetchReferenceFx] - reference FX override for tests
 * @param {(ms: number) => Promise<void>} [deps.sleep] - request spacing override for tests
 * @param {() => number} [deps.now]
 */
const createArbitrageService = (io, deps) => {
  const {
    readJSON, writeJSON, asyncJsonWriter, DATA_DIR, getArbitrageConfig,
    fetchReferenceFx = defaultFetchReferenceFx,
    sleep = defaultSleep,
    now = Date.now,
  } = deps;
  const stateFilePath = path.join(DATA_DIR, STATE_FILE);

  let lastPollDurationMs = null;

  /** @type {Map<string, { markets: any[], fetchedAt: number }>} */
  const marketCache = new Map();
  /** @type {Record<string, any>|null} */
  let sources = null;
  let sourceCurrencyKey = '';
  const getSources = (config) => {
    const currencyKey = `${config.homeCurrency}:${config.quoteCurrencies.join(',')}`;
    if (!sources || sourceCurrencyKey !== currencyKey) {
      const knownCurrencies = [...new Set([...config.quoteCurrencies, config.homeCurrency])];
      sources = deps.sources || createVenueSources({ knownCurrencies });
      sourceCurrencyKey = currencyKey;
      marketCache.clear();
    }
    return sources;
  };
  const emptyReferenceFx = (homeCurrency = null) => ({ homeCurrency, rates: {}, fetchedAt: null, error: null });
  /** @type {{ homeCurrency: string|null, rates: Record<string, number>, fetchedAt: number|null, error: string|null }} */
  let referenceFx = emptyReferenceFx();
  /** @type {{ at: string|null, venues: Record<string, any> }} */
  let snapshot = { at: null, venues: {} };
  /** @type {Map<string, { hits: number, misses: number }>} */
  const conditions = new Map();

  /** @type {import('../gateway/poll-monitor').MonitorOptions['trimAlerts']} */
  const trimAlerts = (alerts, { maxAlerts }) => {
    if (!(alerts.length > maxAlerts)) return alerts;
    // Trim oldest closed episodes first; an open episode is never dropped.
    const open = alerts.filter((a) => a.status === 'open');
    const closed = alerts.filter((a) => a.status !== 'open');
    return [...closed.slice(Math.max(0, closed.length - Math.max(0, maxAlerts - open.length))), ...open]
      .sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
  };

  /** @returns {Promise<void>} */
  const refreshReferenceFx = async (config, isCurrent) => {
    if (!config.referenceFx.enabled) { referenceFx = emptyReferenceFx(); return; }
    // Rates are per home currency; another currency's are wrong, not just old.
    if (referenceFx.homeCurrency !== config.homeCurrency) referenceFx = emptyReferenceFx(config.homeCurrency);
    if (referenceFx.fetchedAt && now() - referenceFx.fetchedAt < config.referenceFx.refreshMs) return;
    try {
      const rates = await fetchReferenceFx(config.homeCurrency);
      if (isCurrent()) referenceFx = { homeCurrency: config.homeCurrency, rates, fetchedAt: now(), error: null };
    } catch (err) {
      // Keep the last good rates; they are only indicative.
      if (isCurrent()) referenceFx = { ...referenceFx, error: err.message };
    }
  };

  /**
   * Read one venue: markets (cached), the books its plan needs, and the analysis.
   * @returns {Promise<Object>}
   */
  const pollVenue = async (id, source, config, isCurrent) => {
    const venueConfig = config.venues[id];
    const startedAt = now();
    const result = { id, label: source?.label || id, ok: false, error: null, at: null, failedBooks: [], analysis: null, durationMs: null };
    if (!source) { result.error = 'No public data source for this venue'; return result; }
    try {
      let cached = marketCache.get(id);
      if (!cached || now() - cached.fetchedAt > MARKETS_TTL_MS) {
        cached = { markets: await source.listMarkets(), fetchedAt: now() };
        if (!isCurrent()) return result;
        marketCache.set(id, cached);
      }
      const plan = planVenue({
        markets: cached.markets,
        home: config.homeCurrency,
        quoteCurrencies: config.quoteCurrencies,
        parity: source.parity || [],
      });
      /** @type {Record<string, any>} */
      const books = {};
      /** @type {Record<string, number>} */
      const bookFetchedAt = {};
      const assetSymbols = new Set(plan.assetMarkets.map((market) => market.symbol));
      const symbols = [...plan.requiredSymbols.filter((symbol) => !assetSymbols.has(symbol)), ...assetSymbols];
      const spacingMs = source.minRequestSpacingMs || 0;
      /** @type {number|null} */
      let lastRequestStartAt = null;
      const waitForSlot = async (canContinue = isCurrent) => {
        if (!isCurrent() || !canContinue()) return false;
        if (spacingMs > 0 && lastRequestStartAt !== null) {
          const waitMs = Math.max(0, lastRequestStartAt + spacingMs - now());
          if (waitMs > 0) await sleep(waitMs);
          if (!isCurrent() || !canContinue()) return false;
        }
        lastRequestStartAt = now();
        return true;
      };
      const maxInFlight = spacingMs > 0 ? MAX_IN_FLIGHT_BOOKS : 1;
      /**
       * Fetch order books with bounded concurrency and start-to-start pacing.
       * @param {string[]} targetSymbols
       * @param {{ shouldSkip?: (symbol: string) => boolean, onSuccess?: (symbol: string) => void, failFast?: boolean }} [options]
       * @returns {Promise<{ failed: boolean }>}
       */
      const fetchBooksPaced = async (targetSymbols, { shouldSkip, onSuccess, failFast = false } = {}) => {
        let failed = false;
        const shouldStop = () => (failFast && failed) || !isCurrent();
        /** @type {Set<Promise<void>>} */
        const inFlight = new Set();
        for (const symbol of targetSymbols) {
          if (shouldStop()) break;
          if (shouldSkip?.(symbol)) continue;
          while (inFlight.size >= maxInFlight) {
            await Promise.race(inFlight);
            if (shouldStop()) break;
          }
          if (shouldStop()) break;
          if (!(await waitForSlot(() => !(failFast && failed)))) break;
          const runFetch = async () => {
            try {
              const book = await source.fetchBook(symbol, config.bookDepth);
              if (!isCurrent()) return;
              books[symbol] = book;
              bookFetchedAt[symbol] = now();
              onSuccess?.(symbol);
            } catch (err) {
              if (!isCurrent()) return;
              failed = true;
              result.failedBooks.push({ symbol, error: err.message });
            }
          };
          const task = runFetch().finally(() => { inFlight.delete(task); });
          inFlight.add(task);
        }
        await Promise.allSettled(inFlight);
        return { failed };
      };
      await fetchBooksPaced(symbols);
      if (!isCurrent()) return result;
      const analyze = (venueBooks, fetchedAt) => analyzeVenue({
        venue: id,
        plan,
        books: venueBooks,
        bookFetchedAt: fetchedAt,
        feeBps: venueConfig.takerFeeBps,
        externalHomePerUnit: referenceFx.rates,
        notionalUsd: config.notionalUsd,
        minEdgeBps: config.alertMinNetBps,
        minAlertNotionalUsd: config.minAlertNotionalUsd,
      });
      /** @type {Set<string>} */
      const confirmedSymbols = new Set();
      const isFreshConfirmed = (symbol) => {
        if (!confirmedSymbols.has(symbol) || !books[symbol] || bookFetchedAt[symbol] == null) return false;
        const maxAgeMs = assetSymbols.has(symbol) ? CONFIRM_BTC_REUSE_MS : CONFIRM_FX_REUSE_MS;
        return now() - bookFetchedAt[symbol] <= maxAgeMs;
      };
      /**
       * Re-fetch only one route's stale legs, reusing pass-scoped confirmed
       * books within their safe skew window, and re-evaluate the route.
       * @returns {Promise<any>} the confirmed route, null when its edge is
       *   gone, undefined when no fresh snapshot could be read
       */
      const confirmRoute = async (route) => {
        const { failed } = await fetchBooksPaced(route.bookSymbols, {
          shouldSkip: isFreshConfirmed,
          onSuccess: (symbol) => confirmedSymbols.add(symbol),
          failFast: true,
        });
        if (failed || !isCurrent()) return undefined;
        const confirmed = evaluateRoute({
          plan,
          buy: route.buy,
          sell: route.sell,
          books,
          bookFetchedAt,
          feeBps: venueConfig.takerFeeBps,
          notionalUsd: config.notionalUsd,
          minEdgeBps: config.alertMinNetBps,
          minAlertNotionalUsd: config.minAlertNotionalUsd,
        });
        // A late re-read says nothing either way, even if it shows no edge.
        if (confirmed?.stale) return undefined;
        return confirmed?.alertBest ? confirmed : null;
      };
      result.analysis = analyze(books, bookFetchedAt);
      // A venue whose BTC books all failed has nothing to say this poll.
      result.ok = plan.assetMarkets.length > 0 && plan.assetMarkets.some((m) => books[m.symbol]);
      if (!result.ok) result.error = plan.assetMarkets.length ? 'Every BTC order book failed to load' : 'No BTC markets in the configured quote currencies';
      else Object.assign(result, await conditionsFor(result, config, confirmRoute));
    } catch (err) {
      result.ok = false;
      result.error = err.message;
    }
    result.at = new Date(now()).toISOString();
    result.durationMs = now() - startedAt;
    return result;
  };

  /** The pair farther from the venue median is the anomalous one. */
  const anomalousPair = (analysis, route) => {
    const pairOf = (symbol) => analysis.pairs.find((p) => p.symbol === symbol);
    // Spread-aware edge, not mid deviation: a wide book's mid can sit far
    // from the reference while neither side of it is tradeable at a profit.
    const edge = (symbol) => pairOf(symbol)?.edgeBps ?? -Infinity;
    const buyEdge = edge(route.buy);
    const sellEdge = edge(route.sell);
    if (buyEdge !== sellEdge) return buyEdge > sellEdge ? route.buy : route.sell;
    // A two-leg route's edges mirror each other, so a tie goes to the pair
    // farther from the venue median, which is the one that moved.
    const deviation = (symbol) => Math.abs(pairOf(symbol)?.deviationBps ?? 0);
    return deviation(route.buy) >= deviation(route.sell) ? route.buy : route.sell;
  };

  /**
   * Conditions that hold in this venue snapshot, keyed for episode tracking.
   * One opportunity per anomalous pair (its best route) so a single slipped
   * pair does not raise an alert for every other pair it loops against.
   */
  const conditionsFor = async (venueResult, config, confirmRoute) => {
    const { analysis } = venueResult;
    const found = [];
    /** Keys whose candidates could not be re-read: neither a hit nor a miss. */
    const unknownKeys = [];
    const routesByAnomaly = new Map();
    for (const route of analysis.routes) {
      if (!route.alertBest) continue;
      const anomaly = anomalousPair(analysis, route);
      if (!routesByAnomaly.has(anomaly)) routesByAnomaly.set(anomaly, []);
      routesByAnomaly.get(anomaly).push(route);
    }
    for (const [anomaly, candidates] of routesByAnomaly) {
      candidates.sort((a, b) => b.alertBest.profitUsd - a.alertBest.profitUsd);
      let route = null;
      let unread = false;
      let rereads = 0;
      for (const candidate of candidates) {
        // A re-read can re-rank: go on while a later scan profit could beat it.
        if (route && candidate.alertBest.profitUsd <= route.alertBest.profitUsd) break;
        // The cap is on venue requests; an already fresh candidate costs none.
        if (candidate.stale && rereads++ >= MAX_CONFIRM_ROUTES) continue;
        const confirmed = candidate.stale ? await confirmRoute(candidate) : candidate;
        if (confirmed === undefined) unread = true;
        if (confirmed && !(route?.alertBest.profitUsd >= confirmed.alertBest.profitUsd)) route = confirmed;
      }
      if (!route) {
        if (unread) unknownKeys.push(`opportunity:${venueResult.id}:${anomaly}`);
        continue;
      }
      const pair = analysis.pairs.find((p) => p.symbol === anomaly);
      found.push({
        key: `opportunity:${venueResult.id}:${anomaly}`,
        type: 'opportunity',
        severity: 'critical',
        venue: venueResult.id,
        venueLabel: venueResult.label,
        pair: pair?.pair || anomaly,
        measure: {
          home: analysis.home,
          routeId: route.id,
          buyPair: route.buyPair,
          sellPair: route.sellPair,
          legs: route.legs,
          netBps: route.alertBest.netBps,
          grossBps: route.alertBest.grossBps,
          notionalUsd: route.alertBest.notionalUsd,
          profitUsd: route.alertBest.profitUsd,
          largestProfitableUsd: route.largestProfitableUsd,
          deviationBps: pair?.deviationBps ?? null,
          impliedMid: pair?.impliedMid ?? null,
          medianImplied: analysis.medianImplied,
        },
      });
    }
    // Executable pairs alert only as opportunities (net of fees, real depth).
    // A dislocation is the watch-only case: a pair that cannot complete a
    // round trip on the venue (no on-venue conversion, e.g. EUR on Gemini)
    // whose top-of-book edge at reference FX is large. It is never actionable.
    for (const pair of analysis.pairs) {
      if (pair.priceBasis !== 'indicative' || !Number.isFinite(pair.edgeBps) || pair.edgeBps < config.dislocationAlertBps) continue;
      if (!Number.isFinite(pair.spreadBps) || pair.spreadBps > config.dislocationMaxSpreadBps) continue;
      found.push({
        key: `dislocation:${venueResult.id}:${pair.symbol}`,
        type: 'dislocation',
        severity: 'info',
        venue: venueResult.id,
        venueLabel: venueResult.label,
        pair: pair.pair,
        measure: {
          home: analysis.home,
          deviationBps: pair.deviationBps,
          externalDeviationBps: pair.externalDeviationBps,
          impliedMid: pair.impliedMid,
          medianImplied: analysis.medianImplied,
          conversionSource: pair.conversionSource,
          conversionPath: pair.conversionPath,
          executable: false,
          spreadBps: pair.spreadBps,
          edgeBps: pair.edgeBps,
          edgeSide: pair.edgeSide,
          buyPrice: pair.buyPrice,
          sellPrice: pair.sellPrice,
          topBidHome: pair.topBidHome,
          topAskHome: pair.topAskHome,
        },
      });
    }
    return { found, unknownKeys };
  };

  /** Rank used for "peak": profit for opportunities, |deviation| for dislocations. */
  const magnitude = (type, measure) => type === 'opportunity' ? (measure.profitUsd ?? 0) : (measure.edgeBps ?? Math.abs(measure.deviationBps ?? 0));

  const notifyOpened = (alert) => {
    const m = alert.current;
    if (alert.type === 'opportunity') {
      tradeEvents.emitTradeEvent('arbitrage_opportunity', 'arbitrage', [
        `ARBITRAGE ${alert.venueLabel}: buy BTC via ${m.buyPair}, sell via ${m.sellPair}`,
        `Net ${fmtBps(m.netBps)} after taker fees at ${fmtHome(m.notionalUsd, m.home)} (est. profit ${fmtHome(m.profitUsd, m.home)})`,
        `${alert.pair} implied ${fmtHome(m.impliedMid, m.home)} vs venue median ${fmtHome(m.medianImplied, m.home)} (${fmtBps(m.deviationBps)})`,
        'Monitoring only: no orders placed.',
      ].join('\n'));
    } else if (!m.executable) {
      // Dislocations are watch-only: the pair cannot round-trip on the venue.
      tradeEvents.emitTradeEvent('arbitrage_dislocation', 'arbitrage',
        `Price dislocation (watch only) ${alert.venueLabel} ${alert.pair}: ${fmtBps(m.edgeBps)} top-of-book edge at reference FX. Not executable on venue: no ${alert.pair.split('/')[1]} conversion market there.`);
    }
  };

  const notifyClosed = (alert) => {
    const minutes = Math.max(1, Math.round((Date.parse(alert.lastSeenAt) - Date.parse(alert.openedAt)) / 60_000));
    tradeEvents.emitTradeEvent('arbitrage_closed', 'arbitrage',
      `Arbitrage ${alert.type} closed: ${alert.venueLabel} ${alert.pair} after ${minutes} min (peak ${alert.type === 'opportunity' ? `${fmtBps(alert.peak?.netBps)}, ${fmtHome(alert.peak?.profitUsd, alert.peak?.home)}` : fmtBps(alert.peak?.edgeBps ?? alert.peak?.deviationBps)})`);
  };

  /** @param {import('../gateway/poll-monitor').AlertContext} context */
  const closeInactiveAlerts = ({ config, alerts, emitAlert, markAlertsChanged }, stopped = !config.enabled) => {
    const isInactive = (venue) => stopped || !config.venues[venue]?.enabled;
    for (const key of conditions.keys()) {
      if (isInactive(key.split(':')[1])) conditions.delete(key);
    }
    for (const venue of Object.keys(snapshot.venues)) {
      if (isInactive(venue)) delete snapshot.venues[venue];
    }
    const at = new Date(now()).toISOString();
    let changed = false;
    for (const alert of alerts) {
      if (alert.status !== 'open' || !isInactive(alert.venue)) continue;
      alert.status = 'closed';
      alert.closedAt = at;
      alert.closeReason = stopped ? 'monitor stopped' : 'venue disabled';
      changed = true;
      markAlertsChanged?.();
      emitAlert(alert);
    }
    return changed;
  };

  /**
   * Advance episode state from this poll's conditions.
   * @param {Array<Object>} found - conditions present this poll
   * @param {Set<string>} observedVenues - venues read successfully this poll
   * @param {Set<string>} unknownKeys - conditions this poll could not confirm either way
   * @param {import('../gateway/poll-monitor').AlertContext} context
   * @returns {boolean} whether alerts changed
   */
  const applyConditions = (found, observedVenues, unknownKeys, { config, alerts, emitAlert, markAlertsChanged }) => {
    const at = new Date(now()).toISOString();
    let changed = false;
    const present = new Set();
    for (const condition of found) {
      present.add(condition.key);
      const streak = conditions.get(condition.key) || { hits: 0, misses: 0 };
      streak.hits++;
      streak.misses = 0;
      conditions.set(condition.key, streak);
      const open = alerts.find((a) => a.key === condition.key && a.status === 'open');
      if (open) {
        open.current = condition.measure;
        open.severity = condition.severity;
        open.lastSeenAt = at;
        open.polls++;
        changed = true;
        markAlertsChanged?.();
        const currencyChanged = open.type === 'opportunity' && (open.peak?.home ?? 'USD') !== condition.measure.home;
        if (currencyChanged || !open.peak || magnitude(open.type, condition.measure) > magnitude(open.type, open.peak)) {
          open.peak = condition.measure;
        }
      } else if (streak.hits >= config.confirmPolls) {
        const alert = {
          id: crypto.randomUUID(),
          key: condition.key,
          type: condition.type,
          severity: condition.severity,
          venue: condition.venue,
          venueLabel: condition.venueLabel,
          pair: condition.pair,
          status: 'open',
          openedAt: at,
          lastSeenAt: at,
          closedAt: null,
          polls: streak.hits,
          current: condition.measure,
          peak: condition.measure,
          dismissed: false,
        };
        alerts.push(alert);
        changed = true;
        markAlertsChanged?.();
        emitAlert(alert);
        notifyOpened(alert);
        arbitrageLogger.info(`ℹ️ Arbitrage ${alert.type} opened: ${alert.venueLabel} ${alert.pair}`, {
          action: 'alert-open', venue: alert.venue, pair: alert.pair, type: alert.type,
        });
      }
    }
    // Restored open episodes start with zero misses and count this poll too.
    for (const alert of alerts) {
      if (alert.status === 'open' && !conditions.has(alert.key) && observedVenues.has(alert.venue)) {
        conditions.set(alert.key, { hits: 0, misses: 0 });
      }
    }
    for (const [key, streak] of conditions) {
      if (present.has(key) || unknownKeys.has(key)) continue;
      const venue = key.split(':')[1];
      // A venue that failed to load this poll tells us nothing about its conditions.
      if (!observedVenues.has(venue)) continue;
      streak.hits = 0;
      streak.misses++;
      const open = alerts.find((a) => a.key === key && a.status === 'open');
      if (open && streak.misses >= config.closeAfterPolls) {
        open.status = 'closed';
        open.closedAt = at;
        changed = true;
        markAlertsChanged?.();
        notifyClosed(open);
        emitAlert(open);
      }
      if (!open || open.status === 'closed') conditions.delete(key);
    }
    return changed;
  };

  /** @param {import('../gateway/poll-monitor').PollContext} context */
  const runPoll = async ({ config, isCurrent, getAlertList, emitAlert, markAlertsChanged, pollCount, finishPoll }) => {
    const startedAt = now();
    await refreshReferenceFx(config, isCurrent);
    if (!isCurrent()) return;
    const pollSources = getSources(config);
    const venueIds = VENUE_IDS.filter((id) => config.venues[id]?.enabled);
    const results = await Promise.all(venueIds.map((id) => pollVenue(id, pollSources[id], config, isCurrent)));
    if (!isCurrent()) return;

    const venues = {};
    const observed = new Set();
    const found = [];
    const unknownKeys = new Set();
    for (const result of results) {
      venues[result.id] = result;
      if (!result.ok || !result.analysis) continue;
      observed.add(result.id);
      found.push(...result.found);
      for (const key of result.unknownKeys) unknownKeys.add(key);
    }
    snapshot = { at: new Date(now()).toISOString(), venues };
    const alerts = getAlertList();
    const changed = applyConditions(found, observed, unknownKeys, { config, alerts, emitAlert, markAlertsChanged });
    lastPollDurationMs = now() - startedAt;
    const failed = results.filter((r) => !r.ok);
    if (failed.length) {
      arbitrageLogger.warn(`⚠️ Arbitrage poll: ${failed.length}/${results.length} venues unavailable`, {
        action: 'poll', failed: failed.map((r) => `${r.id}: ${r.error}`),
      });
    }
    finishPoll(snapshot.at, changed || alerts.some((a) => a.status === 'open') || pollCount % 30 === 0, changed);
  };

  const getStatusDetails = (config, alerts) => {
    const venueSources = sources || getSources(config);
    return {
      dashboardVersion: ARBITRAGE_DASHBOARD_VERSION,
      enabled: config.enabled,
      lastPollDurationMs,
      referenceFx: {
        enabled: config.referenceFx.enabled,
        fetchedAt: referenceFx.fetchedAt ? new Date(referenceFx.fetchedAt).toISOString() : null,
        error: referenceFx.error,
        currencies: Object.keys(referenceFx.rates).length,
      },
      venues: VENUE_IDS.map((id) => {
        const v = snapshot.venues[id];
        return {
          id,
          label: v?.label || venueSources[id]?.label || id,
          enabled: Boolean(config.venues[id]?.enabled),
          takerFeeBps: config.venues[id]?.takerFeeBps,
          ok: v ? v.ok : null,
          error: v?.error || null,
          at: v?.at || null,
          durationMs: v?.durationMs ?? null,
          pairs: v?.analysis?.pairs?.length ?? 0,
          failedBooks: v?.failedBooks?.length ?? 0,
          skewSkippedRoutes: v?.analysis?.skewSkippedRoutes ?? 0,
          bookSpanMs: v?.analysis?.bookSpanMs ?? null,
        };
      }),
      // Dismissed alerts are hidden from the dashboard list, so they are not counted.
      openAlerts: alerts.filter((a) => a.status === 'open' && !a.dismissed).length,
      openOpportunities: alerts.filter((a) => a.status === 'open' && !a.dismissed && a.type === 'opportunity').length,
    };
  };

  /** Latest per-venue analysis (pairs + top routes) for the dashboard. */
  const getSnapshot = ({ routesPerVenue = 10 } = {}) => ({
    at: snapshot.at,
    venues: Object.fromEntries(Object.entries(snapshot.venues).map(([id, v]) => [id, {
      id: v.id,
      label: v.label,
      ok: v.ok,
      error: v.error,
      at: v.at,
      failedBooks: v.failedBooks,
      analysis: v.analysis && { ...v.analysis, routes: v.analysis.routes.slice(0, routesPerVenue) },
    }])),
  });

  /** @type {{ revision: number, alerts: any[], sorted: any[] } | null} */
  let sortedAlertsCache = null;
  const getSortedAlerts = (alerts, alertRevision) => {
    if (
      sortedAlertsCache &&
      Number.isInteger(alertRevision) &&
      sortedAlertsCache.revision === alertRevision &&
      sortedAlertsCache.alerts === alerts
    ) {
      return sortedAlertsCache.sorted;
    }
    // Pre-parse openedAt once per alert before sorting (open episodes first, then newest-opened first).
    const sorted = alerts
      .map((alert) => ({
        alert,
        isClosed: alert.status === 'open' ? 0 : 1,
        openedMs: Date.parse(alert.openedAt),
      }))
      .sort((a, b) => (a.isClosed - b.isClosed) || (b.openedMs - a.openedMs))
      .map((entry) => entry.alert);
    if (Number.isInteger(alertRevision)) {
      sortedAlertsCache = { revision: alertRevision, alerts, sorted };
    }
    return sorted;
  };

  const monitor = createPollMonitor({
    name: 'Arbitrage',
    room: ROOM,
    io,
    getConfig: getArbitrageConfig,
    runPoll,
    stateFile: stateFilePath,
    readJSON,
    writeJSON,
    asyncJsonWriter,
    queueWhileActive: true,
    getStatusDetails,
    // Open episodes first, then newest-opened first.
    selectAlerts: (alerts, { status, type } = {}, alertRevision) => {
      const sorted = getSortedAlerts(alerts, alertRevision);
      if (!status && !type) return sorted;
      return sorted.filter((a) => (!status || a.status === status) && (!type || a.type === type));
    },
    retainOnClear: (alert) => alert.status === 'open',
    trimAlerts,
    // A restored open episode is tracked again from the next poll.
    loadExtraState: () => conditions.clear(),
    onStart: closeInactiveAlerts,
    onStop: (context) => closeInactiveAlerts(context, true),
    onConfigChange: (context) => {
      getSources(context.config);
      return closeInactiveAlerts(context);
    },
  });
  return { ...monitor, getSnapshot };
};

module.exports = { createArbitrageService };
