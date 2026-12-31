// @ts-check
/**
 * Telegram Notification Module
 *
 * Subscribes to trade events and routes them to Telegram.
 * Factory function pattern (like createHealthMonitor).
 */

const os = require('node:os');
const timersPromises = require('node:timers/promises');
const { tradeEvents } = require('../trade-events');
const { getNotificationConfig } = require('../config/config-utils');
const { APP_ROOT, DATA_DIR } = require('../config/paths');
const { scrubSecretText } = require('./ai-security');
const {
  buildDailySummary, formatFundSummaryLines, escapeTelegramMarkdown,
  readNotifierState, updateNotifierState, flushNotifierState,
} = require('./daily-summary');
const { createContextLogger } = require('../logger');
const { NOTIFIER_REQUEST_TIMEOUT_MS } = require('../timing-constants');

/**
 * Module-level context logger. The notifier is exchange-agnostic (it fans out
 * events from every fund), so `module` is the only stable context; per-call
 * data carries the channel/transport detail.
 */
const notifierLogger = createContextLogger({ module: 'notifier' });

const TELEGRAM_API = 'https://api.telegram.org/bot';
const MAX_MESSAGE_LENGTH = 4000;
// Cap on messages waiting for the next flush. During a Telegram outage the
// oldest are dropped (and summarised in one notice) so stale alerts cannot
// pile up ahead of new critical ones.
const MAX_QUEUED_MESSAGES = 200;
const TELEGRAM_MAX_RETRIES = 3;
const TELEGRAM_RETRY_MAX_DELAY_MS = 30_000;
// The gateway gives the whole shutdown 30s (SHUTDOWN_TIMEOUT_MS) and awaits
// stop() first, so the notifier's drain must finish well inside that.
const STOP_DRAIN_DEADLINE_MS = 10_000;
const DIGEST_SEPARATOR = '\n---\n';
const DIGEST_RETRY_MS = 5 * 60_000;

const defaultSleep = (ms) => timersPromises.setTimeout(ms, undefined, { ref: false });

/**
 * Event emoji, critical set, TP-switch aliases and the opt-in rule all derive
 * from the shared catalog (shared/notification-events.mjs).
 */
const {
  CRITICAL_NOTIFICATION_EVENTS: CRITICAL_EVENTS,
  resolveNotificationEventKey,
  requiresNotificationOptIn,
  notificationEmoji,
} = require('../../shared/notification-events.mjs');

/**
 * Check whether `now` falls inside the configured quiet-hours window.
 * Pure function of config + a Date (defaulting to the real clock at call
 * time) so the overnight-range branch (`start > end`, e.g. 23-7) is
 * independently testable without real timers.
 * @param {{enabled: boolean, start: number, end: number}} quietHours
 * @param {Date} [now]
 * @returns {boolean}
 */
const isQuietHours = (quietHours, now = new Date()) => {
  if (!quietHours.enabled) return false;
  const hour = now.getHours();
  const { start, end } = quietHours;
  // Handle overnight ranges (e.g., 23-7)
  if (start > end) {
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
};

/** @returns {boolean} Whether both Telegram credentials are set. */
const hasCredentials = (telegram) => Boolean(telegram.botToken && telegram.chatId);

/**
 * Whether anything may be sent: notifications are on and Telegram is configured.
 * @param {Object} config - Full notification config (`getNotificationConfig()` shape)
 * @returns {boolean}
 */
const canSend = (config) => config.enabled && hasCredentials(config.telegram);

/**
 * Whether the operator wants this event type at all, now or in the quiet-hours
 * digest.
 * @param {Object} config - Full notification config (`getNotificationConfig()` shape)
 * @param {string} eventType
 * @returns {boolean}
 */
const isEventEnabled = (config, eventType) => {
  if (!canSend(config)) return false;

  const switchKey = resolveNotificationEventKey(eventType);

  // Advisory alerts require an explicit opt-in, even for partial configs.
  if (requiresNotificationOptIn(eventType) && config.events[switchKey] !== true) return false;

  // Check event toggle
  return config.events[switchKey] !== false;
};

/** @returns {boolean} Whether quiet hours hold this event for the digest; critical events never are. */
const isHeldByQuietHours = (config, eventType, now = new Date()) =>
  isQuietHours(config.quietHours, now) && !CRITICAL_EVENTS.has(eventType);

/**
 * Decide whether an event type should be delivered right now. Pure function
 * of the full notification config + event type, so the gating order
 * (operator event-toggle checked *before* the quiet-hours/critical-bypass
 * check) is independently testable and pinned against regression.
 * @param {Object} config - Full notification config (`getNotificationConfig()` shape)
 * @param {string} eventType
 * @param {Date} [now]
 * @returns {boolean}
 */
const shouldSendEvent = (config, eventType, now = new Date()) =>
  isEventEnabled(config, eventType) && !isHeldByQuietHours(config, eventType, now);

/** @param {number} count @param {string} reason */
const droppedNotice = (count, reason) =>
  `⚠️ ${count} older notification${count === 1 ? ' was' : 's were'} dropped ${reason}`;

/**
 * Compute the delay (ms) until the next occurrence of `hour:00` local time,
 * rolling to tomorrow when that time has already passed today. Pure
 * function of hour + now so scheduleDailySummary's two branches
 * ("target already passed" vs "target still ahead") are independently
 * testable without real timers.
 * @param {number} hour - Target hour in [0, 23]
 * @param {Date} [now]
 * @returns {number} Non-negative delay in milliseconds
 */
const computeDailySummaryDelay = (hour, now = new Date()) => {
  const target = new Date(now);
  target.setHours(hour, 0, 0, 0);
  if (target <= now) {
    target.setDate(target.getDate() + 1);
    // Today's hour may not exist (clocks going forward move it); tomorrow's does.
    target.setHours(hour, 0, 0, 0);
  }
  return target.getTime() - now.getTime();
};

/** `os.homedir()` throws when HOME is unset and the user has no passwd entry. */
const homeDir = () => {
  try {
    return os.homedir();
  } catch {
    return '';
  }
};

/**
 * Exception text can carry full local paths, which name the operating system
 * account, so local folders are shortened before a message leaves the machine.
 * Only whole path segments match, so `/home/al` leaves `/home/alice` alone.
 * Longest folder first.
 * @param {string} text
 * @returns {string}
 */
const shortenLocalPaths = (text) => [[DATA_DIR, 'data'], [APP_ROOT, '.'], [os.tmpdir(), 'tmp'], [homeDir(), '~']]
  // A folder that is only `/` becomes empty here and is skipped.
  .map(([folder, label]) => [folder.replace(/\/+$/, ''), label])
  .filter(([folder]) => folder)
  .sort(([a], [b]) => b.length - a.length)
  .reduce((result, [folder, label]) => {
    const literal = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wholeSegments = new RegExp(`(?<![\\p{L}\\p{N}_.~-])${literal}(?!\\.?[\\p{L}\\p{N}_-])`, 'gu');
    return result.replace(wholeSegments, () => label);
  }, text);

/**
 * Group messages so each group, joined by `separator`, fits one Telegram message.
 * @param {string[]} messages
 * @param {string} separator
 * @returns {string[][]}
 */
const batchMessages = (messages, separator) => {
  const groups = [];
  let length = 0;
  for (const msg of messages) {
    const joined = length + separator.length + msg.length;
    if (groups.length === 0 || joined > MAX_MESSAGE_LENGTH) {
      groups.push([msg]);
      length = msg.length;
    } else {
      groups[groups.length - 1].push(msg);
      length = joined;
    }
  }
  return groups;
};

/**
 * Create a notifier instance
 * @param {Object} [options]
 * @param {(ms: number) => Promise<void>} [options.sleep] - Retry-delay wait; injectable so tests need not really sleep
 * @param {() => void} [options.onStatsChanged] - Notify observers after a stats change
 * @param {(exchange: string, pair: string) => Promise<any>} [options.requestStatus] - Engine `regime:status` for the daily summary; without it the summary reads disk
 * @returns {Object} Notifier instance
 */
const createNotifier = ({ sleep = defaultSleep, onStatsChanged = () => {}, requestStatus } = {}) => {
  let config = getNotificationConfig();
  let queue = [];
  // Messages evicted from `queue` by the cap since the last flush
  let droppedCount = 0;
  // Messages already handed to a send (in flight) and not yet settled
  let inFlightMessages = 0;
  // At most one non-urgent flush may occupy the send tail at a time
  let flushInFlight = false;
  let flushTimer = null;
  let dailySummaryTimer = null;
  // Non-critical messages held during quiet hours, sent as one digest after it
  /** @type {Array<{text: string}>} */
  let held = [];
  let heldDropped = 0;
  let digestInFlight = false;
  let retryAt = 0;
  let quietTimer = null;
  let tradeHandler = null;
  const pendingSends = new Set();
  let stopPromise = null;
  // Set by stop(): retries are abandoned so a Telegram outage cannot hold shutdown.
  let stopping = false;
  const retryWakers = new Set();
  // Sends are serialized through one tail so batches (and retries of an earlier
  // batch) are delivered in enqueue order.
  /** @type {Promise<boolean|void>} */
  let sendTail = Promise.resolve();

  const trackSend = (promise) => {
    pendingSends.add(promise);
    promise.then(() => pendingSends.delete(promise), () => pendingSends.delete(promise));
    return promise;
  };

  // Stats
  let stats = {
    sent: 0,
    errors: 0,
    queueDepth: 0,
    lastSentAt: null,
    dailySent: 0,
    dailyErrors: 0,
    dailyResetAt: Date.now(),
  };
  // A disconnected or failing observer must never interrupt notification delivery.
  const notifyStatsChanged = () => {
    try { onStatsChanged(); } catch { /* delivery owns its own result */ }
  };

  /**
   * Format a trade event into a Telegram message
   * @param {Object} event - Trade event
   * @returns {string}
   */
  const formatEvent = (event) => {
    const emoji = notificationEmoji(event.type);
    // event.exchange is an internal identifier (e.g. "coinbase"), not
    // user/feed-derived text, so it's safe to wrap in bold unescaped.
    const exchange = event.exchange ? `*${event.exchange}*` : '';
    // Regime events carry their fund pair so a multi-fund exchange's alert
    // names the fund it is about (issue #1030).
    const pair = typeof event.data?.pair === 'string' ? ` ${escapeTelegramMarkdown(event.data.pair)}` : '';
    const lines = [`${emoji} ${exchange}${pair}`];
    const message = typeof event.message === 'string' ? shortenLocalPaths(event.message) : event.message;
    lines.push(escapeTelegramMarkdown(message));
    return lines.join('\n');
  };

  /**
   * One Telegram sendMessage attempt. Never throws.
   * @param {string} text - Message text
   * @param {boolean} markdown - Send with parse_mode Markdown
   * @returns {Promise<{ok: boolean, retryable?: boolean, retryAfterMs?: number, plainTextRetry?: boolean, status?: number|string, desc?: string}>}
   */
  const attemptTelegramSend = async (text, markdown, telegram = config.telegram) => {
    // Credentials can be cleared while a batch or digest is still being sent.
    if (!hasCredentials(telegram)) {
      return { ok: false, status: 'not-configured', desc: 'Bot token or chat ID is not set', retryable: false };
    }
    // The token shows up raw, percent-encoded, and in the URL form (encoded, with
    // the ':' after the bot id restored). Failure text is scrubbed of all three.
    const encodedToken = encodeURIComponent(telegram.botToken);
    const urlToken = encodedToken.replace('%3A', ':');
    const scrub = (value) => scrubSecretText(String(value ?? ''), [telegram.botToken, urlToken]);
    const url = `${TELEGRAM_API}${urlToken}/sendMessage`;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: telegram.chatId,
          text,
          ...(markdown && { parse_mode: 'Markdown' }),
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(NOTIFIER_REQUEST_TIMEOUT_MS),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok) return { ok: true };
      const desc = scrub(data.description || resp.statusText);
      const retryAfterSec = Number(data.parameters?.retry_after);
      return {
        ok: false,
        status: resp.status,
        desc,
        // 429 and 5xx are transient; other 4xx (bad token, chat not found) never succeed on retry
        retryable: resp.status === 429 || resp.status >= 500,
        retryAfterMs: Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0,
        // A Markdown entity-parse 400 can still be delivered as plain text
        plainTextRetry: markdown && resp.status === 400 && /can't parse entities/i.test(String(desc)),
      };
    } catch (err) {
      return { ok: false, status: err.status || 'unknown', desc: scrub(err.message || String(err)), retryable: true, retryAfterMs: 0 };
    }
  };

  /**
   * Send a message to Telegram. Transient failures (network error, timeout,
   * 5xx, 429) are retried with capped backoff inside the tracked promise so
   * flush() still waits for them; a Markdown parse rejection gets one
   * plain-text retry; other failures are final.
   * @param {string} text - Message text
   * @returns {Promise<boolean>}
   */
  const sendTelegram = (text, { urgent = false } = {}) => {
    // Urgent sends (the last-resort process guards) must not queue behind an
    // earlier batch that is in retry backoff or a slow attempt: the process
    // is about to exit and the drain window is only seconds.
    if (urgent) return trackSend(deliverTelegram(text));
    const run = sendTail.then(() => deliverTelegram(text));
    sendTail = run.catch(() => {});
    return trackSend(run);
  };

  const deliverTelegram = async (text) => {
    let markdown = true;
    let outgoing = text;
    for (let attempt = 0; ; attempt++) {
      const result = await attemptTelegramSend(outgoing, markdown);
      if (result.ok) {
        stats.sent++;
        stats.dailySent++;
        stats.lastSentAt = new Date().toISOString();
        notifyStatsChanged();
        return true;
      }

      if (result.plainTextRetry) {
        markdown = false;
        outgoing = text.replace(/\\([_*`[\]])/g, '$1'); // drop the Markdown escapes: they would show literally
        notifierLogger.warn(`⚠️ 📨 Telegram rejected Markdown (${result.desc}) — resending as plain text`, {
          transport: 'telegram',
          status: result.status,
          error: result.desc,
        });
        continue;
      }

      if (result.retryable && attempt < TELEGRAM_MAX_RETRIES && !stopping) {
        const delayMs = Math.min(TELEGRAM_RETRY_MAX_DELAY_MS, Math.max(result.retryAfterMs, 1000 * 2 ** attempt));
        notifierLogger.warn(`⚠️ 📨 Telegram send failed (${result.status}): ${result.desc} — retry ${attempt + 1}/${TELEGRAM_MAX_RETRIES} in ${delayMs}ms`, {
          transport: 'telegram',
          status: result.status,
          error: result.desc,
          attempt: attempt + 1,
          delayMs,
        });
        const { promise: woken, resolve: wake } = Promise.withResolvers();
        retryWakers.add(wake);
        await Promise.race([sleep(delayMs), woken]);
        retryWakers.delete(wake);
        if (stopping) return recordSendFailure(result);
        continue;
      }

      return recordSendFailure(result);
    }
  };

  const recordSendFailure = (result) => {
    stats.errors++;
    stats.dailyErrors++;
    notifyStatsChanged();
    notifierLogger.error(`❌ 📨 Telegram send failed (${result.status}): ${result.desc}`, {
      transport: 'telegram',
      status: result.status,
      error: result.desc,
    });
    return false;
  };

  /**
   * Flush queued messages
   */
  const flushQueue = ({ urgent = false } = {}) => {
    if (queue.length === 0) return;
    // A previous non-urgent flush is still delivering (or retrying): leave
    // these messages queued so they join the next batch instead of stacking
    // more work on the send tail.
    if (!urgent && flushInFlight) return;

    const messages = queue.splice(0);
    if (droppedCount > 0) {
      messages.unshift(droppedNotice(droppedCount, 'while Telegram was unreachable'));
      droppedCount = 0;
    }
    inFlightMessages += messages.length;
    stats.queueDepth = queueDepth();
    notifyStatsChanged();
    const settled = () => {
      inFlightMessages -= messages.length;
      stats.queueDepth = queueDepth();
      notifyStatsChanged();
    };

    const batches = batchMessages(messages, DIGEST_SEPARATOR).map((group) => group.join(DIGEST_SEPARATOR));

    if (urgent) {
      // Bypass the serialized tail but keep this flush's own batches in order
      const run = batches.reduce(
        (chain, b) => chain.then(async (sent) => (await sendTelegram(b, { urgent })) && sent),
        Promise.resolve(true)
      );
      run.then(settled, settled);
      return trackSend(run);
    }

    // Queue every batch on the serialized send tail; a failed batch does not
    // stop the later ones
    flushInFlight = true;
    const run = Promise.all(batches.map((b) => sendTelegram(b))).then((results) => results.every(Boolean));
    const done = () => {
      flushInFlight = false;
      settled();
    };
    run.then(done, done);
    return trackSend(run);
  };

  const armFlushTimer = () => {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushQueue();
      // Messages left queued because a send is still in flight: look again next interval
      if (queue.length > 0) armFlushTimer();
    }, config.rateLimitMs);
  };

  const queueDepth = () => queue.length + held.length + inFlightMessages;

  /** Trim a list to the cap, oldest first. @returns {number} Messages dropped */
  const capMessages = (list) => list.splice(0, list.length - MAX_QUEUED_MESSAGES).length;

  /**
   * Enqueue a message for sending
   * @param {string} text
   */
  const enqueue = (text) => {
    queue.push(text);
    if (queue.length > MAX_QUEUED_MESSAGES) droppedCount += capMessages(queue);
    stats.queueDepth = queueDepth();
    notifyStatsChanged();

    if (!flushTimer) armFlushTimer();
  };

  const clearQuietTimer = () => {
    clearTimeout(quietTimer);
    quietTimer = null;
  };

  /** Wake at the end of the quiet-hours window while anything is held. */
  const armQuietTimer = () => {
    if (quietTimer || held.length === 0) return;
    quietTimer = setTimeout(() => {
      quietTimer = null;
      releaseHeld();
    }, computeDailySummaryDelay(config.quietHours.end));
    quietTimer.unref?.();
  };

  /** Held messages outlive a gateway restart, so none is lost or sent early. */
  const persistHeld = () => {
    /** @param {Error} err */
    const onError = (err) => {
      notifierLogger.warn(`⚠️ 📨 Could not save held notifications: ${err.message}`, {
        action: 'quiet-hours', error: err.message,
      });
    };
    try {
      updateNotifierState({ held: [...held], heldDropped }, { onError });
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  /**
   * Send the digest batch by batch. A held message is forgotten only once
   * Telegram accepted it, so a failure or restart resumes with the rest.
   * @returns {Promise<boolean>}
   */
  const sendDigest = async () => {
    const dropped = heldDropped;
    const header = [`🌙 Quiet hours digest (${held.length})`];
    if (dropped > 0) header.push(droppedNotice(dropped, 'during quiet hours'));
    const items = [...header.map((text) => ({ text })), ...held];
    let noticePending = dropped;
    for (const group of batchMessages(items.map((item) => item.text), DIGEST_SEPARATOR)) {
      if (!(await sendTelegram(group.join(DIGEST_SEPARATOR)))) return false;
      const delivered = new Set(items.splice(0, group.length));
      held = held.filter((entry) => !delivered.has(entry));
      // Switching notifications off mid-send may already have reset the count.
      heldDropped = Math.max(0, heldDropped - noticePending);
      noticePending = 0;
      persistHeld();
      stats.queueDepth = queueDepth();
      notifyStatsChanged();
    }
    return true;
  };

  /** Deliver what quiet hours held, once they are over. */
  const releaseHeld = () => {
    if (held.length === 0 || digestInFlight || stopping) return;
    // A timer can fire early, or the window can have been edited.
    if (isQuietHours(config.quietHours)) {
      armQuietTimer();
      return;
    }
    // A failed digest waits for its retry timer; trade events must not hurry it.
    if (Date.now() < retryAt) return;
    clearQuietTimer();
    digestInFlight = true;
    trackSend(sendDigest()).then((sent) => {
      digestInFlight = false;
      if (stopping) return;
      if (sent) {
        releaseHeld();
        return;
      }
      clearQuietTimer();
      retryAt = Date.now() + DIGEST_RETRY_MS;
      quietTimer = setTimeout(() => {
        quietTimer = null;
        releaseHeld();
      }, DIGEST_RETRY_MS);
      quietTimer.unref?.();
    });
  };

  const hold = (text) => {
    held.push({ text });
    if (held.length > MAX_QUEUED_MESSAGES) heldDropped += capMessages(held);
    persistHeld();
    stats.queueDepth = queueDepth();
    notifyStatsChanged();
    armQuietTimer();
  };

  /**
   * Flush the pending queue immediately, cancelling the rate-limit timer.
   * Used by shutdown and by the last-resort process guards (issue #532), where
   * waiting out `config.rateLimitMs` would mean the operator never hears about
   * the fault that is killing the process. The queued batches are sent
   * urgently: they do not wait behind earlier batches that are retrying.
   * @returns {Promise<boolean>}
   */
  const flush = async () => drainQueue({ urgent: true });

  const drainQueue = async ({ urgent }) => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    let successful = true;
    // Loop: a non-urgent flush skipped behind an in-flight one leaves messages
    // queued, so keep going until the queue is empty and nothing is pending.
    // The caller (stop) bounds this with its drain deadline.
    do {
      flushQueue({ urgent });
      while (pendingSends.size) {
        const results = await Promise.allSettled([...pendingSends]);
        successful = results.every((result) => result.status === 'fulfilled' && result.value !== false) && successful;
      }
    } while (queue.length > 0);
    return successful;
  };

  /**
   * Handle incoming trade event
   * @param {Object} event
   */
  const handleTradeEvent = (event) => {
    if (!isEventEnabled(config, event.type)) return;
    const text = formatEvent(event);
    if (isHeldByQuietHours(config, event.type)) {
      hold(text);
      return;
    }
    // The window may have ended before its timer ran (a sleeping machine).
    if (!isQuietHours(config.quietHours)) releaseHeld();
    enqueue(text);
  };

  /**
   * Schedule daily summary
   */
  const scheduleDailySummary = () => {
    if (dailySummaryTimer) {
      clearTimeout(dailySummaryTimer);
      dailySummaryTimer = null;
    }
    if (!config.dailySummaryEnabled) return;

    const now = new Date();
    const delay = computeDailySummaryDelay(config.dailySummaryHour, now);
    const dueAt = now.getTime() + delay;
    dailySummaryTimer = setTimeout(() => {
      // A timer can fire early by the wall clock: wait out the rest, or today's
      // summary would be sent now and again when it is due.
      if (Date.now() < dueAt) {
        scheduleDailySummary();
        return;
      }
      // A failure must not stop the daily cadence or surface as an unhandled
      // rejection. Tracked so stop() waits for a summary being built.
      trackSend(sendDailySummary()).catch((err) => {
        notifierLogger.error(`❌ 📨 Daily summary failed: ${err.message}`, {
          action: 'daily-summary',
          error: err.message,
        });
      });
      // Reschedule for next day
      scheduleDailySummary();
    }, delay);
  };

  /**
   * Build and send daily summary
   */
  const sendDailySummary = async () => {
    if (!canSend(config)) return true;

    const date = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const summary = await buildDailySummary({ requestStatus, logger: notifierLogger });
    const lines = [`📊 *Daily Summary* (${date})\n`, ...summary.lines];

    // Add notification stats
    lines.push(`_Messages today: ${stats.dailySent}, Errors: ${stats.dailyErrors}_`);

    // Reset daily counters
    stats.dailySent = 0;
    stats.dailyErrors = 0;
    stats.dailyResetAt = Date.now();
    notifyStatsChanged();

    const results = await Promise.all(batchMessages(lines, '\n').map((group) => sendTelegram(group.join('\n'))));
    const sent = results.every(Boolean);
    // An undelivered summary keeps its period, so the next one covers it.
    if (sent) summary.commit();
    return sent;
  };

  /**
   * Start the notifier
   */
  const start = () => {
    stopPromise = null;
    stopping = false;
    config = getNotificationConfig();

    if (!config.enabled) {
      notifierLogger.info('ℹ️ 📨 Notifications disabled', { action: 'start', enabled: false });
      return;
    }

    if (!hasCredentials(config.telegram)) {
      notifierLogger.info('ℹ️ 📨 Notifications enabled but Telegram not configured', {
        action: 'start',
        transport: 'telegram',
        configured: false,
      });
      return;
    }

    // Subscribe to trade events
    tradeHandler = handleTradeEvent;
    tradeEvents.on('trade', tradeHandler);
    notifyStatsChanged();

    // Schedule daily summary
    scheduleDailySummary();

    // Pick up what quiet hours held before a restart.
    const saved = readNotifierState();
    // A digest still in flight from before a stop already owns the list.
    if (!digestInFlight) {
      held = Array.isArray(saved.held) ? [...saved.held] : [];
      heldDropped = Number(saved.heldDropped) || 0;
    }
    retryAt = 0;
    releaseHeld();

    notifierLogger.info('ℹ️ 📨 Notifier started', { action: 'start' });
  };

  /**
   * Stop the notifier
   */
  const stop = () => {
    if (stopPromise) return stopPromise;
    if (tradeHandler) {
      tradeEvents.removeListener('trade', tradeHandler);
      tradeHandler = null;
      notifyStatsChanged();
    }

    if (dailySummaryTimer) {
      clearTimeout(dailySummaryTimer);
      dailySummaryTimer = null;
    }

    // Held messages stay saved for the next start; switching notifications off
    // or clearing the Telegram credentials discards them.
    clearQuietTimer();
    if (!canSend(config) && held.length > 0) {
      held = [];
      heldDropped = 0;
      persistHeld();
    }

    // Abandon retry backoff: wake any sleeping retry and refuse further retries.
    stopping = true;
    for (const wake of retryWakers) wake();
    retryWakers.clear();

    // Own queued batches and sends that already left the queue (including
    // daily summaries and test notifications), sharing one drain on repeats.
    // Bounded: attempts already in flight may take up to their own 10s abort
    // each, so cap the whole drain well under the gateway's shutdown deadline.
    let deadlineTimer;
    const deadline = new Promise((resolve) => {
      deadlineTimer = setTimeout(() => {
        notifierLogger.warn('⚠️ 📨 Notifier drain deadline reached on stop — abandoning unsent messages', {
          action: 'stop',
          deadlineMs: STOP_DRAIN_DEADLINE_MS,
        });
        resolve(false);
      }, STOP_DRAIN_DEADLINE_MS);
      deadlineTimer.unref?.();
    });
    const drainAndFlushState = async () => {
      const sent = await drainQueue({ urgent: false });
      try {
        await flushNotifierState();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        notifierLogger.warn(`⚠️ 📨 Could not flush notifier state on stop: ${message}`, {
          action: 'stop',
          error: message,
        });
      }
      return sent;
    };
    const drain = Promise.race([drainAndFlushState(), deadline]).finally(() => clearTimeout(deadlineTimer)).catch((err) => {
      notifierLogger.error(`❌ 📨 Flush on stop failed: ${err.message}`, { action: 'stop', error: err.message });
      return false;
    }).then((sent) => {
      notifierLogger.info('ℹ️ 📨 Notifier stopped', { action: 'stop' });
      return sent;
    }).finally(() => {
      // A disabled notifier can later send a test message without start().
      // A subsequent stop must drain that new work, not reuse a stale result.
      if (stopPromise === drain) stopPromise = null;
    });
    stopPromise = drain;
    return drain;
  };

  /**
   * Hot-reload configuration from the saved notification settings
   */
  const updateConfig = () => {
    config = getNotificationConfig();
    const wasRunning = !!tradeHandler;

    if (config.enabled && !wasRunning) {
      start();
    } else if (!canSend(config) && wasRunning) {
      stop();
    } else if (wasRunning) {
      // Already running: `start()` only re-subscribes/reschedules on an
      // enabled-transition, so a live dailySummaryHour change would
      // otherwise sit unused until the process restarts (issue #426).
      scheduleDailySummary();
      // The quiet-hours window may have moved or been switched off.
      // Saved settings may also have fixed what failed the last digest.
      clearQuietTimer();
      retryAt = 0;
      releaseHeld();
    }
    notifyStatsChanged();
  };

  /**
   * Send a test notification
   * @param {{botToken?: string, chatId?: string}} [draft]
   * @returns {Promise<{success: boolean, error?: string}>}
   */
  const sendTest = (draft) => trackSend((async () => {
    const telegram = { ...getNotificationConfig().telegram, ...draft };

    if (!hasCredentials(telegram)) {
      return { success: false, error: 'Bot token and chat ID are required' };
    }

    const result = await attemptTelegramSend('🧪 *Critical Mass* - Test notification\nTelegram integration is working!', true, telegram);
    return result.ok ? { success: true } : { success: false, error: draft ? 'Telegram rejected the test or could not be reached. Check the bot token and chat ID.' : result.desc };
  })());

  /**
   * Get notifier stats
   * @returns {Object}
   */
  const getStats = () => ({
    ...stats,
    queueDepth: queueDepth(),
    isRunning: !!tradeHandler,
    config: {
      enabled: config.enabled,
      hasToken: !!config.telegram.botToken,
      hasChatId: !!config.telegram.chatId,
    },
  });

  return {
    start,
    stop,
    flush,
    updateConfig,
    sendTest,
    getStats,
  };
};

module.exports = {
  resolveNotificationEventKey,
  createNotifier,
  escapeTelegramMarkdown,
  formatFundSummaryLines,
  isQuietHours,
  shouldSendEvent,
  computeDailySummaryDelay,
  CRITICAL_EVENTS,
};
