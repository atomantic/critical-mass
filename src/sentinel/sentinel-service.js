// @ts-check
/**
 * Sentinel Service
 *
 * Core service for monitoring RSS feeds for market-moving events.
 * Follows the createUpDownService factory pattern.
 */

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fetchAllFeeds, sanitizeLink, MAX_TITLE_LENGTH } = require('./feed-poller');
const { compileKeywordMatchers, classifyByKeywords, classifyByAI, resolveSeverity, sanitizeForTelegram } = require('./classifier');
const { createContextLogger } = require('../logger');
const { createPollMonitor } = require('../gateway/poll-monitor');
const { tradeEvents } = require('../trade-events');
const { isActiveSentinelAlert, SENTINEL_ACTIVE_WINDOW_MS } = require('../../shared/sentinel-alert-window.mjs');

/**
 * Sentinel watches news feeds, not a trading pair, so `module` is the only
 * stable context; poll counts and errors ride along per call.
 */
const sentinelLogger = createContextLogger({ module: 'sentinel-service' });

const STATE_FILE = 'sentinel-state.json';
// Overall per-poll budget for AI classification. Items still unclassified at the
// deadline are alerted with their keyword severity so a slow provider can't delay alerts.
const AI_CLASSIFY_DEADLINE_MS = 20_000;
const MAX_SEEN_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Feed identifiers are attacker-controlled: truncate them so the persisted
// dedup map stays small, and cap its size with FIFO eviction.
const SEEN_GUID_STATE_VERSION = 2; // v1 stored SHA-256 digests of guid/source
const MAX_SEEN_GUIDS = 10_000;
const MAX_SEEN_KEY_LENGTH = 128;
const MAX_CONCURRENT_AI_CLASSIFICATIONS = 3;
// Telegram messages sent per poll; the rest are summarised in one extra event.
const MAX_TELEGRAM_ALERTS_PER_POLL = 10;
const SEEN_REFRESH_SAVE_THRESHOLD_MS = 60 * 60 * 1000;

// Keep head and tail so long ids that differ only in a suffix stay distinct.
const seenGuidKey = (guid) => {
  const str = String(guid);
  const half = MAX_SEEN_KEY_LENGTH / 2;
  return str.length <= MAX_SEEN_KEY_LENGTH ? str : `${str.slice(0, half)}…${str.slice(-half)}`;
};
const seenSourceKey = (source) => source === null || source === undefined
  ? null
  : String(source).slice(0, MAX_SEEN_KEY_LENGTH);

/**
 * Create the Sentinel service
 * @param {Object} io - realtime bus (src/gateway/realtime-bus.js)
 * @param {Object} deps
 * @param {import('../gateway/poll-monitor').MonitorOptions['readJSON']} deps.readJSON - Read JSON file
 * @param {import('../gateway/poll-monitor').MonitorOptions['writeJSON']} deps.writeJSON - Write JSON file
 * @param {import('../gateway/poll-monitor').MonitorOptions['asyncJsonWriter']} [deps.asyncJsonWriter] - Coalescing async JSON writer
 * @param {string} deps.DATA_DIR - Data directory path
 * @param {() => import('../gateway/poll-monitor').MonitorConfig} deps.getSentinelConfig - Get sentinel config
 * @param {Function} [deps.fetchAllFeeds] - Feed fetcher override for tests
 * @param {ReturnType<typeof import('../ai/provider-store').createProviderStore>} [deps.providers] - Shared AI provider store (optional for keyword-only operation)
 * @param {Function} [deps.classifyByAI] - AI classifier override for tests
 * @param {number} [deps.aiClassifyDeadlineMs] - Per-poll AI classification deadline override for tests
 */
const createSentinelService = (io, deps) => {
  // Poll-monitor revisions restart at 1 when recreated. A fresh opaque
  // identity prevents a previous process's confirmation matching this one.
  const alertEpoch = randomUUID();
  const { readJSON, writeJSON, asyncJsonWriter, DATA_DIR, getSentinelConfig, fetchAllFeeds: fetchFeeds = fetchAllFeeds,
    providers, classifyByAI: classifyAI = (item, config, signal) => classifyByAI(providers, item, config, signal, aiStatus),
    aiClassifyDeadlineMs = AI_CLASSIFY_DEADLINE_MS } = deps;
  const stateFilePath = path.join(DATA_DIR, STATE_FILE);
  // Last AI classification outcome, surfaced in the status so a silent failure is visible.
  const aiStatus = {
    lastError: /** @type {string | null} */ (null),
    lastErrorAt: /** @type {string | null} */ (null),
    lastSuccessAt: /** @type {string | null} */ (null),
    /** @param {string} error */
    recordError(error) {
      // A call still in flight when the operator disables AI must not bring the error back.
      if (!getSentinelConfig().aiClassification?.enabled) return;
      aiStatus.lastError = error;
      aiStatus.lastErrorAt = new Date().toISOString();
    },
    recordSuccess() { aiStatus.lastError = null; aiStatus.lastSuccessAt = new Date().toISOString(); },
  };

  /** @type {Map<string, {ts: number, source: string|null}>} digested guid -> metadata */
  let seenGuids = new Map();
  let seenGuidsDirtySince = 0;
  let seenGuidsAddedSinceSave = false;

  // Feed acquisition health (cumulative counters persist; current* reflect the latest poll).
  let lastSuccessfulFetchAt = null;
  let lastFullySuccessfulPollAt = null;
  let failedPollCount = 0; // poll cycles where every enabled feed failed
  let feedFailureCount = 0; // cumulative individual feed failures
  /** @type {{ enabled: number, succeeded: number, failed: number, failures: Array<{feed: string, category: string}> } | null} */
  let currentFeedOutcome = null;

  /** Evict the oldest-inserted records (Map order) beyond MAX_SEEN_GUIDS. */
  const enforceSeenGuidBudgets = () => {
    let evicted = 0;
    for (const guid of seenGuids.keys()) {
      if (seenGuids.size <= MAX_SEEN_GUIDS) break;
      seenGuids.delete(guid);
      evicted++;
    }
    return evicted;
  };

  /** Record/refresh a seen item, moving it to the newest end of the FIFO. */
  const markSeen = (seenKey, item) => {
    if (!seenGuidsDirtySince) seenGuidsDirtySince = Date.now();
    if (!seenGuids.has(seenKey)) seenGuidsAddedSinceSave = true;
    seenGuids.delete(seenKey);
    seenGuids.set(seenKey, { ts: Date.now(), source: seenSourceKey(item.source) });
    enforceSeenGuidBudgets();
  };

  // v1 state keyed items by digest, which can't be matched against raw guids. Items
  // published before its last successful fetch were already seen: skip them until a
  // poll has re-seen every enabled feed under the new keys.
  /** @type {number | null} */
  let legacyCutoff = null;

  const loadSeenGuids = (saved) => {
    const persisted = saved?.seenGuids;
    seenGuids = new Map();
    seenGuidsDirtySince = 0;
    seenGuidsAddedSinceSave = false;
    const v1Cutoff = saved?.seenGuidsVersion === 1 ? Date.parse(saved.lastSuccessfulFetchAt) : saved?.legacyCutoff;
    legacyCutoff = Number.isFinite(v1Cutoff) ? v1Cutoff : null;
    if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return;
    for (const rawGuid in persisted) {
      if (!Object.hasOwn(persisted, rawGuid)) continue;
      const value = persisted[rawGuid];
      const rawTimestamp = typeof value === 'number' ? value : Number(value?.ts);
      const ts = Number.isFinite(rawTimestamp) ? rawTimestamp : 0;
      const rawSource = typeof value === 'number' ? null : value?.source;
      const guid = seenGuidKey(rawGuid);
      const previous = seenGuids.get(guid);
      if (!previous || ts >= previous.ts) seenGuids.set(guid, { ts, source: seenSourceKey(rawSource) });
    }
    enforceSeenGuidBudgets();
  };

  const migrateAlert = (alert) => {
    if (!alert || typeof alert !== 'object') return alert;
    const title = typeof alert.title === 'string' ? alert.title.slice(0, MAX_TITLE_LENGTH) : alert.title;
    const sourceUrl = typeof alert.sourceUrl === 'string' ? sanitizeLink(alert.sourceUrl) : alert.sourceUrl;
    return title === alert.title && sourceUrl === alert.sourceUrl ? alert : { ...alert, title, sourceUrl };
  };

  const loadExtraState = (saved) => {
    loadSeenGuids(saved);
    lastSuccessfulFetchAt = saved?.lastSuccessfulFetchAt || null;
    lastFullySuccessfulPollAt = saved?.lastFullySuccessfulPollAt || null;
    failedPollCount = saved?.failedPollCount || 0;
    feedFailureCount = saved?.feedFailureCount || 0;
    currentFeedOutcome = null;
    // AI outcomes are in-memory only; a restored state must not keep the old ones.
    aiStatus.lastError = aiStatus.lastErrorAt = aiStatus.lastSuccessAt = null;
  };

  const saveExtraState = () => {
    return {
      seenGuidsVersion: SEEN_GUID_STATE_VERSION,
      ...(legacyCutoff === null ? {} : { legacyCutoff }),
      seenGuids: Object.fromEntries(seenGuids),
      lastSuccessfulFetchAt,
      lastFullySuccessfulPollAt,
      failedPollCount,
      feedFailureCount,
    };
  };

  /**
   * Prune seen GUIDs older than the retention window when their feed was removed
   * from config, or when their feed succeeded in a poll without listing them
   * (gone from the feed). A poll passes its failures; applyConfig passes null,
   * so only removed feeds' entries can go there. Configured but disabled feeds
   * keep their entries, and a failing feed's items survive until it recovers.
   * Legacy entries with no recorded feed are pruned only when every enabled feed
   * succeeded in a poll. Entries younger than the retention window are never pruned.
   * @param {Array<{name?: string, enabled?: boolean}>} feeds
   * @param {Array<{feed: string}> | null} failures poll failures, or null when no poll ran
   * @returns {number} pruned count
   */
  const pruneSeenGuids = (feeds, failures) => {
    const configured = new Set((feeds || []).map(f => seenSourceKey(f.name)));
    const enabled = new Set((feeds || []).filter(f => f.enabled !== false).map(f => seenSourceKey(f.name)));
    const polled = failures !== null;
    const failed = new Set((failures || []).map(f => seenSourceKey(f.feed)));
    const cutoff = Date.now() - MAX_SEEN_AGE_MS;
    let pruned = 0;
    for (const [guid, { ts, source }] of seenGuids) {
      if (ts >= cutoff) continue;
      const removed = source !== null && !configured.has(source);
      const feedOk = polled && (source === null
        ? enabled.size > 0 && failed.size === 0
        : enabled.has(source) && !failed.has(source));
      if (removed || feedOk) { seenGuids.delete(guid); pruned++; }
    }
    return pruned;
  };

  /**
   * Normalize a fetcher result. Plain item arrays (legacy injected fetchers)
   * count as a fully successful single-feed fetch.
   */
  const normalizeFetchResult = (result) => {
    if (Array.isArray(result)) {
      return { items: result, enabled: 1, succeeded: 1, failed: 0, failures: [] };
    }
    return {
      items: Array.isArray(result?.items) ? result.items : [],
      enabled: result?.enabled || 0,
      succeeded: result?.succeeded || 0,
      failed: result?.failed || 0,
      failures: Array.isArray(result?.failures) ? result.failures : [],
    };
  };

  /**
   * Build an alert from a keyword match and an optional AI classification.
   * @param {Object} item - Normalized feed item
   * @param {{severity: string, matchedKeywords: string[]}} keywordResult
   * @param {Object|null} aiResult - AI classification, or null when off/failed/late
   * @returns {Object} Alert
   */
  const buildAlert = (item, keywordResult, aiResult) => {
    const id = randomUUID();
    return {
      id,
      title: item.title.slice(0, MAX_TITLE_LENGTH),
      source: item.source,
      sourceUrl: sanitizeLink(item.link),
      category: aiResult?.category || 'unknown',
      // The AI severity may only upgrade the keyword severity, never downgrade it, and
      // an invalid/out-of-enum AI value is ignored entirely (issue #212F).
      severity: resolveSeverity(keywordResult.severity, aiResult?.severity),
      summary: aiResult?.summary || item.description.slice(0, 200),
      suggestedAction: aiResult?.suggestedAction || null,
      matchedKeywords: keywordResult.matchedKeywords,
      publishedAt: item.pubDate,
      detectedAt: new Date().toISOString(),
      dismissed: false,
    };
  };

  // The event names stay literal so the notification catalog test can see them.
  /** @param {'critical'|'warning'} severity @param {string} message */
  const emitSentinelEvent = (severity, message) => {
    if (severity === 'critical') tradeEvents.emitTradeEvent('sentinel_critical', 'sentinel', message);
    else tradeEvents.emitTradeEvent('sentinel_warning', 'sentinel', message);
  };

  /** @param {import('../gateway/poll-monitor').PollContext} context */
  const runPoll = async ({ config, isCurrent, getAlertList, emitAlert, markAlertsChanged, finishPoll }) => {
    const seenCountBefore = seenGuids.size;
    const fetched = normalizeFetchResult(await fetchFeeds(config.feeds || []));
    if (!isCurrent()) return;
    const items = fetched.items;
    let newAlerts = 0;
    let suppressed = 0;
    // Seen records older than MAX_SEEN_AGE_MS are pruned, so after a gap that long
    // (Sentinel disabled, or every feed failing) the feed's old items look new. Mark
    // them seen without alerting; likewise any item published before the retention window.
    const gapSinceFetch = lastSuccessfulFetchAt ? Date.now() - Date.parse(lastSuccessfulFetchAt) : 0;
    const afterLongGap = gapSinceFetch > MAX_SEEN_AGE_MS;
    const staleBefore = Date.now() - MAX_SEEN_AGE_MS;

    // Pass 1 (synchronous): refresh/suppress already-known items and collect keyword matches.
    /** @type {Array<{item: Object, seenKey: string, keywordResult: Object, aiResult: Object|null}>} */
    const candidates = [];
    const pendingGuids = new Set();
    let compiledKeywords = null;
    for (const item of items) {
      const seenKey = seenGuidKey(item.guid);
      if (seenGuids.has(seenKey) || pendingGuids.has(seenKey)) {
        // Refresh timestamp so items still in feed don't expire after MAX_SEEN_AGE_MS.
        // Without this, items that remain in the feed for >7 days get pruned and re-alerted
        // on the next poll (issue #695).
        if (seenGuids.has(seenKey)) markSeen(seenKey, item);
        continue;
      }

      const publishedAt = Date.parse(item.pubDate);
      if (afterLongGap || publishedAt < staleBefore || publishedAt <= (legacyCutoff ?? -Infinity)) {
        markSeen(seenKey, item);
        suppressed++;
        continue;
      }

      pendingGuids.add(seenKey);
      compiledKeywords ??= compileKeywordMatchers(config.keywords);
      candidates.push({ item, seenKey, keywordResult: classifyByKeywords(item, compiledKeywords), aiResult: null });
    }

    // Pass 2: classify all keyword matches concurrently under ONE deadline. Quota
    // accounting stays inside classifyByAI (one call per matched item, as before).
    // Anything unfinished at the deadline keeps aiResult = null (keyword severity).
    const matched = candidates.filter(c => c.keywordResult);
    if (matched.length > 0) {
      let timer;
      const controller = new AbortController();
      const { signal } = controller;
      /** @type {Promise<void>} */
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(); }, aiClassifyDeadlineMs);
      });
      let nextMatch = 0;
      const worker = async () => {
        while (!signal.aborted) {
          const index = nextMatch++;
          if (index >= matched.length) return;
          const c = matched[index];
          try {
            const aiResult = await classifyAI(c.item, config.aiClassification, signal);
            if (!signal.aborted) c.aiResult = aiResult ?? null;
          } catch {
            // Keep keyword classification for this item.
          }
        }
      };
      const classifications = Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_AI_CLASSIFICATIONS, matched.length) }, worker));
      try {
        await Promise.race([classifications, deadline]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!isCurrent()) return;

    // Pass 3: commit in feed order. Mark each item seen only after the lifecycle
    // check above, so stop() can persist safely without recording an item whose
    // alert was never committed.
    const alerts = getAlertList();
    /** @type {Array<{severity: 'critical'|'warning', message: string}>} */
    const telegramAlerts = [];
    for (const { item, seenKey, keywordResult, aiResult } of candidates) {
      markSeen(seenKey, item);
      if (!keywordResult) continue;
      const alert = buildAlert(item, keywordResult, aiResult);

      alerts.push(alert);
      markAlertsChanged?.();
      newAlerts++;

      emitAlert(alert);

      // Emit critical/warning alerts via tradeEvents for Telegram. alert.title
      // and (when AI classification is off/failed) alert.summary carry raw,
      // untrusted feed content — sanitizeForTelegram already protects the
      // AI-derived summary/suggestedAction (issue #212F) but title and the
      // raw-description fallback were never run through it, so an unescaped
      // `*`/`_`/`` ` ``/`[`/`]` in a feed item could break Markdown parsing
      // (silently dropping delivery) or inject fake formatting. Sanitize only
      // for the Telegram message — the stored/emitted `alert` object keeps
      // the raw title/summary for the dashboard display. The notifier escapes
      // Markdown again; sanitizeForTelegram stays because it also collapses
      // newlines and truncates (#2493).
      const tgTitle = sanitizeForTelegram(alert.title, 200);
      const tgSummary = sanitizeForTelegram(alert.summary, 300);
      if (alert.severity === 'critical') {
        telegramAlerts.push({ severity: 'critical',
          message: `NEWS ALERT\n${tgTitle}\n${tgSummary}\n${alert.suggestedAction ? `Action: ${alert.suggestedAction}` : ''}` });
      } else if (alert.severity === 'warning') {
        telegramAlerts.push({ severity: 'warning',
          message: `News Warning\n${tgTitle}\n${tgSummary}` });
      }
    }

    // Cap Telegram traffic per poll so one bulk feed cannot flood the shared notifier
    // queue and push held trade alerts out. Critical alerts go first; feed order is
    // kept within each severity (Array.sort is stable).
    telegramAlerts.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
    for (const { severity, message } of telegramAlerts.slice(0, MAX_TELEGRAM_ALERTS_PER_POLL)) {
      emitSentinelEvent(severity, message);
    }
    const leftOut = telegramAlerts.slice(MAX_TELEGRAM_ALERTS_PER_POLL);
    if (leftOut.length > 0) {
      const criticalLeftOut = leftOut.filter(a => a.severity === 'critical').length;
      const warningLeftOut = leftOut.length - criticalLeftOut;
      const parts = [];
      if (criticalLeftOut > 0) parts.push(`${criticalLeftOut} critical`);
      if (warningLeftOut > 0) parts.push(`${warningLeftOut} news`);
      emitSentinelEvent(criticalLeftOut > 0 ? 'critical' : 'warning',
        `${parts.join(' and ')} alerts from this poll were not sent to Telegram individually. All are recorded in Sentinel.`);
    }

    const now = new Date().toISOString();
    currentFeedOutcome = {
      enabled: fetched.enabled,
      succeeded: fetched.succeeded,
      failed: fetched.failed,
      failures: fetched.failures.map(f => ({ feed: String(f.feed), category: String(f.category) })),
    };
    feedFailureCount += fetched.failed;
    if (fetched.succeeded > 0) lastSuccessfulFetchAt = now;
    if (fetched.enabled > 0 && fetched.failed === 0) {
      lastFullySuccessfulPollAt = now;
      legacyCutoff = null;
    }
    const allFailed = fetched.enabled > 0 && fetched.succeeded === 0;
    if (allFailed) failedPollCount++;
    if (fetched.failed > 0) {
      sentinelLogger.warn(`⚠️ Sentinel poll: ${fetched.failed}/${fetched.enabled} feeds failed`, {
        action: 'poll',
        failedFeeds: fetched.failed,
        enabledFeeds: fetched.enabled,
      });
    }

    if (newAlerts > 0) {
      sentinelLogger.info(`ℹ️ Sentinel poll: ${newAlerts} new alerts from ${items.length} items`, {
        action: 'poll',
        newAlerts,
        items: items.length,
      });
    }
    const pruned = pruneSeenGuids(config.feeds, fetched.failures);
    const seenChanged = seenGuids.size > seenCountBefore;
    const seenRefreshDue = seenGuidsDirtySince > 0 && Date.now() - seenGuidsDirtySince >= SEEN_REFRESH_SAVE_THRESHOLD_MS;
    const save = newAlerts > 0 || suppressed > 0 || pruned > 0 || fetched.failed > 0
      || seenChanged || seenGuidsAddedSinceSave || seenRefreshDue;
    finishPoll(now, save, newAlerts > 0);
    if (save) {
      seenGuidsDirtySince = 0;
      seenGuidsAddedSinceSave = false;
    }
  };

  /**
   * Feed health: disabled | no-feeds | unknown (no poll yet) | healthy |
   * degraded (some feeds failed) | unavailable (all enabled feeds failed).
   * Only diagnostics-safe fields (feed names + failure categories) are exposed.
   */
  const getFeedHealth = (config) => {
    const o = currentFeedOutcome;
    let state;
    if (!config.enabled) state = 'disabled';
    else if (!(config.feeds || []).some(f => f.enabled !== false)) state = 'no-feeds';
    else if (!o) state = 'unknown';
    else if (o.enabled > 0 && o.succeeded === 0) state = 'unavailable';
    else if (o.failed > 0) state = 'degraded';
    else state = 'healthy';
    return {
      feedState: state,
      enabledFeeds: o?.enabled ?? 0,
      succeededFeeds: o?.succeeded ?? 0,
      failedFeeds: o?.failed ?? 0,
      failedFeedDetails: o?.failures ?? [],
      lastSuccessfulFetchAt,
      lastFullySuccessfulPollAt,
      failedPollCount,
      feedFailureCount,
    };
  };

  /**
   * Proactive AI provider readiness matching classifyByAI in classifier.js.
   * @returns {{ ready: boolean, providerName: string | null, defaultModel: string | null, reason: string | null }}
   */
  const getAiReadiness = () => {
    if (!providers || typeof providers.resolveActiveSync !== 'function') {
      return { ready: false, providerName: null, defaultModel: null, reason: 'No enabled API provider is configured' };
    }
    let activeProvider;
    try {
      activeProvider = providers.resolveActiveSync();
    } catch (error) {
      return { ready: false, providerName: null, defaultModel: null, reason: error.message };
    }
    if (!activeProvider) {
      return { ready: false, providerName: null, defaultModel: null, reason: 'No enabled API provider is configured' };
    }
    const providerName = activeProvider.name || activeProvider.id || null;
    if (!activeProvider.defaultModel) {
      return {
        ready: false,
        providerName,
        defaultModel: null,
        reason: 'The active AI provider has no Default Model; choose one in AI Providers',
      };
    }
    return { ready: true, providerName, defaultModel: activeProvider.defaultModel, reason: null };
  };

  // Alerts older than the active window stay listed until dismissed but no longer count.
  const getStatusDetails = (config, alerts) => {
    const now = Date.now();
    let activeAlerts = 0;
    let criticalAlerts = 0;
    let warningAlerts = 0;
    let undismissedAlerts = 0;
    let nextBannerExpiryAt = Infinity;
    for (const a of alerts) {
      if (!a.dismissed) {
        undismissedAlerts++;
        if (isActiveSentinelAlert(a, now)) {
          activeAlerts++;
          if (a.severity === 'critical') criticalAlerts++;
          else if (a.severity === 'warning') warningAlerts++;
          if (a.severity === 'critical' || a.severity === 'warning') {
            // Include the next expiry across every page, even when the
            // critical alert is not present in the capped client preview.
            nextBannerExpiryAt = Math.min(nextBannerExpiryAt, Date.parse(a.detectedAt) + SENTINEL_ACTIVE_WINDOW_MS + 1);
          }
        }
      }
    }
    return {
      ...getFeedHealth(config),
      activeAlerts,
      criticalAlerts,
      warningAlerts,
      undismissedAlerts,
      nextBannerExpiryAt: Number.isFinite(nextBannerExpiryAt) ? nextBannerExpiryAt : null,
      alertEpoch,
      seenItems: seenGuids.size,
      aiLastError: aiStatus.lastError,
      aiLastErrorAt: aiStatus.lastErrorAt,
      aiLastSuccessAt: aiStatus.lastSuccessAt,
      aiReadiness: getAiReadiness(),
    };
  };

  /** @type {WeakMap<object, number>} */
  const recencyCache = new WeakMap();

  /**
   * Recency timestamp for alert ordering. Prefer publishedAt (what the UI
   * shows); fall back to detectedAt. Unparseable/missing dates sort as oldest
   * so a bad feed entry cannot scatter the list.
   * @param {Object} alert
   * @returns {number}
   */
  const alertRecencyMs = (alert) => {
    let cached = recencyCache.get(alert);
    if (cached === undefined) {
      const raw = alert.publishedAt || alert.detectedAt;
      const ms = typeof raw === 'number'
        ? raw
        : typeof raw === 'string'
          ? Date.parse(raw)
          : raw instanceof Date
            ? raw.getTime()
            : Number.NaN;
      cached = Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
      recencyCache.set(alert, cached);
    }
    return cached;
  };

  /** @type {import('../gateway/poll-monitor').Alert[] | null} */
  let cachedSourceAlerts = null;
  let cachedSourceLength = -1;
  /** @type {import('../gateway/poll-monitor').Alert | undefined} */
  let cachedFirstAlert;
  /** @type {import('../gateway/poll-monitor').Alert | undefined} */
  let cachedLastAlert;
  /** @type {import('../gateway/poll-monitor').Alert[]} */
  let cachedSortedAlerts = [];

  /** @param {import('../gateway/poll-monitor').Alert[]} alerts */
  const getSortedAlerts = (alerts) => {
    const len = alerts.length;
    const first = len > 0 ? alerts[0] : undefined;
    const last = len > 0 ? alerts[len - 1] : undefined;
    if (
      alerts !== cachedSourceAlerts
      || len !== cachedSourceLength
      || first !== cachedFirstAlert
      || last !== cachedLastAlert
    ) {
      cachedSourceAlerts = alerts;
      cachedSourceLength = len;
      cachedFirstAlert = first;
      cachedLastAlert = last;
      cachedSortedAlerts = alerts.slice().sort((a, b) => alertRecencyMs(b) - alertRecencyMs(a));
    }
    return cachedSortedAlerts;
  };

  const monitor = createPollMonitor({
    name: 'Sentinel',
    room: 'sentinel',
    io,
    getConfig: getSentinelConfig,
    runPoll,
    stateFile: stateFilePath,
    readJSON,
    writeJSON,
    asyncJsonWriter,
    getStatusDetails,
    // Feed order is independent of publication order.
    selectAlerts: (alerts, filter = {}) => {
      const sorted = getSortedAlerts(alerts);
      const { severity, severities, activeOnly, dismissed, q, source, category } = filter;
      const severitySet = Array.isArray(severities) && severities.length > 0
        ? new Set(severities.filter((entry) => typeof entry === 'string'))
        : null;
      const normalizedQ = typeof q === 'string' ? q.trim().toLowerCase() : '';
      const normalizedSource = typeof source === 'string' ? source.trim().toLowerCase() : '';
      const normalizedCategory = typeof category === 'string' ? category.trim().toLowerCase() : '';
      if (
        !severity
        && !severitySet
        && !activeOnly
        && typeof dismissed !== 'boolean'
        && !normalizedQ
        && !normalizedSource
        && !normalizedCategory
      ) {
        return sorted.slice();
      }
      const now = activeOnly ? Date.now() : 0;
      return sorted.filter((alert) => {
        if (severity && alert.severity !== severity) return false;
        if (severitySet && !severitySet.has(alert.severity)) return false;
        if (activeOnly && !isActiveSentinelAlert(alert, now)) return false;
        if (typeof dismissed === 'boolean' && Boolean(alert.dismissed) !== dismissed) return false;
        if (normalizedSource && String(alert.source || '').trim().toLowerCase() !== normalizedSource) return false;
        if (normalizedCategory && String(alert.category || '').trim().toLowerCase() !== normalizedCategory) return false;
        if (normalizedQ) {
          const keywords = Array.isArray(alert.matchedKeywords) ? alert.matchedKeywords.join(' ') : '';
          const haystack = [
            alert.title,
            alert.summary,
            alert.source,
            alert.category,
            alert.suggestedAction,
            keywords,
          ]
            .filter((part) => typeof part === 'string' && part.length > 0)
            .join('\n')
            .toLowerCase();
          if (!haystack.includes(normalizedQ)) return false;
        }
        return true;
      });
    },
    trimAlerts: (alerts, config) => {
      const maxAlerts = config.maxAlerts || 200;
      return alerts.length > maxAlerts ? alerts.slice(-maxAlerts) : alerts;
    },
    loadExtraState,
    saveExtraState,
    onConfigChange: ({ config }) => {
      if (!config.aiClassification?.enabled) aiStatus.lastError = aiStatus.lastErrorAt = null;
      pruneSeenGuids(config.feeds, null);
    },
    migrateAlert,
  });
  return { ...monitor, getAlertEpoch: () => alertEpoch };
};

module.exports = { createSentinelService, MAX_SEEN_GUIDS };
