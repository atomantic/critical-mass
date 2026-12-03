// Trade event types that raise a toast. Regime entries and take-profit fills
// carry the P&L the operator watches; fund lifecycle changes are informational.
// The Simple DCA types (order_filled, complete, sell_placed, skipped) stay until
// Simple DCA is removed (#2391).
export const TOAST_TRADE_EVENT_TYPES = new Set([
  'buy_filled',
  'body_tp_filled',
  'tp_filled',
  'fund_closed',
  'fund_draining',
  'sell_placed',
  'order_filled',
  'complete',
  'error',
  'skipped',
])

// Map trade event types to toast types
export function tradeEventToToast(event) {
  const typeMap = {
    body_tp_filled: { type: 'success', title: 'Take-Profit Filled' },
    tp_filled: { type: 'success', title: 'Take-Profit Filled' },
    fund_closed: { type: 'info', title: `[${event.exchange}] Fund Closed` },
    fund_draining: { type: 'info', title: `[${event.exchange}] Fund Draining` },
    starting: { type: 'info', title: `[${event.exchange}] Starting` },
    checking_orders: { type: 'info', title: `[${event.exchange}] Checking Orders` },
    order_filled: { type: 'success', title: `[${event.exchange}] Order Filled` },
    price_check: { type: 'info', title: `[${event.exchange}] Price Check` },
    balance_check: { type: 'info', title: `[${event.exchange}] Balance` },
    buy_placing: { type: 'trade', title: `[${event.exchange}] Placing Buy` },
    buy_placed: { type: 'trade', title: `[${event.exchange}] Buy Placed` },
    buy_filled: { type: 'success', title: `[${event.exchange}] Buy Filled` },
    sell_placed: { type: 'trade', title: `[${event.exchange}] Sell Placed` },
    complete: { type: 'success', title: `[${event.exchange}] Cycle Complete` },
    error: { type: 'error', title: `[${event.exchange}] Error` },
    skipped: { type: 'warning', title: `[${event.exchange}] Skipped` },
    disabled: { type: 'warning', title: `[${event.exchange}] Disabled` },
  }

  const config = typeMap[event.type] || { type: 'info', title: `[${event.exchange}]` }
  return {
    ...config,
    message: event.message,
  }
}
