// @ts-check
/**
 * Trade event emitter for real-time WebSocket updates
 * Centralizes event emission so UI can receive live trade updates
 */

const EventEmitter = require('events');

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
