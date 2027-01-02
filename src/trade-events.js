// @ts-check
/**
 * Trade event emitter for real-time WebSocket updates
 * Centralizes event emission so UI can receive live trade updates
 */

const EventEmitter = require('node:events');

/**
 * @typedef {Object} TradeEvent
 * @property {string} type - Event type
 * @property {string} exchange - Exchange name
 * @property {string} message - Human-readable message
 * @property {Object} [data] - Additional event data
 * @property {string} timestamp - ISO timestamp
 */

/**
 * Notification-setting vocabulary: the celestial-body events `body_tp_placed`
 * and `body_tp_filled` are governed by the `tp_placed` / `tp_filled`
 * notification switches (see shared/notification-events.mjs).
 */
class TradeEventEmitter extends EventEmitter {
  /**
   * Emit a trade event
   * @param {string} type - Event type (e.g., 'buy_filled', 'spread_pause', 'error')
   * @param {string} exchange - Exchange name
   * @param {string} message - Human-readable message
   * @param {Object} [data] - Additional event data
   */
  emitTradeEvent(type, exchange, message, data = {}) {
    /** @type {TradeEvent} */
    const event = {
      type,
      exchange,
      message,
      data,
      timestamp: new Date().toISOString(),
    };
    this.emit('trade', event);
  }

  error(exchange, message, errorData = {}) {
    this.emitTradeEvent('error', exchange, message, errorData);
  }

  // ============================================================================
  // Regime Engine Events
  // ============================================================================
  // The trailing `extra` argument carries fund identity (e.g. `{ pair }`) so a
  // multi-fund exchange's notifications say which fund they are about.

  spreadPause(exchange, spreadBps, threshold, extra = {}) {
    this.emitTradeEvent('spread_pause', exchange,
      `Spread pause: ${spreadBps.toFixed(1)} bps > ${threshold} bps`,
      { ...extra, spreadBps, threshold });
  }

  safeMode(exchange, reason, extra = {}) {
    this.emitTradeEvent('safe_mode', exchange,
      `SAFE mode: ${reason}`,
      { ...extra, reason });
  }

  activeMode(exchange, extra = {}) {
    this.emitTradeEvent('active_mode', exchange,
      'Returned to ACTIVE mode',
      { ...extra });
  }

  /**
   * @param {string} exchange
   * @param {{drawdownPercent: number, limitPercent: number, resetHours: number, equityDepleted: boolean}} pause
   *   `resetHours` is 0 when no timed reset applies to this pause.
   * @param {Object} [extra]
   */
  drawdownPause(exchange, { drawdownPercent, limitPercent, resetHours, equityDepleted }, extra = {}) {
    const drawdown = `${drawdownPercent.toFixed(1)}%`;
    const recovery = `drawdown falls below ${limitPercent / 2}%`;
    let cause = `drawdown ${drawdown} reached the ${limitPercent}% limit`;
    let resume = `Buying resumes when ${recovery}${resetHours > 0 ? `, after ${resetHours}h,` : ''} or when you press Resume.`;
    if (equityDepleted) {
      cause = `fund equity is depleted (drawdown ${drawdown}, limit ${limitPercent}%)`;
      resume = `It does not resume on a timer, only when ${recovery}.`;
    }
    this.emitTradeEvent('drawdown_pause', exchange,
      `Drawdown pause: ${cause}. New buys are paused; take-profits stay in place. ${resume}`,
      { ...extra, drawdownPercent, limitPercent, resetHours, equityDepleted });
  }

  /**
   * @param {string} exchange
   * @param {{reason: 'recovered'|'timed_reset', drawdownPercent: number, limitPercent: number, resetHours: number}} resume
   * @param {Object} [extra]
   */
  drawdownResumed(exchange, { reason, drawdownPercent, limitPercent, resetHours }, extra = {}) {
    const drawdown = `${drawdownPercent.toFixed(1)}%`;
    const why = reason === 'timed_reset'
      ? `the ${resetHours}h timed reset moved the peak to current equity. Drawdown is now ${drawdown} of a ${limitPercent}% limit`
      : `drawdown recovered to ${drawdown} (limit ${limitPercent}%)`;
    this.emitTradeEvent('drawdown_resumed', exchange,
      `Drawdown pause ended: ${why}. New buys are no longer paused by drawdown.`,
      { ...extra, reason, drawdownPercent, limitPercent });
  }

  capReached(exchange, capType, current, limit, extra = {}) {
    this.emitTradeEvent('cap_reached', exchange,
      `${capType} cap reached: ${current}/${limit}`,
      { ...extra, capType, current, limit });
  }

  cycleReset(exchange, cyclesCompleted, realizedPnL, extra = {}) {
    this.emitTradeEvent('cycle_reset', exchange,
      `Cycle reset (${cyclesCompleted} completed, $${realizedPnL.toFixed(2)} realized)`,
      { ...extra, cyclesCompleted, realizedPnL });
  }

  regimeHourlySummary(exchange, regime, entries, exposure, drawdown, extra = {}) {
    this.emitTradeEvent('regime_hourly', exchange,
      `Hour: regime=${regime} entries=${entries} exposure=${exposure} drawdown=${drawdown}%`,
      { ...extra, regime, entries, exposure, drawdown });
  }
}

// Singleton instance
const tradeEvents = new TradeEventEmitter();

module.exports = { tradeEvents, TradeEventEmitter };
