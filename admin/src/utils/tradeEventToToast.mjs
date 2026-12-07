// Trade event types that raise a toast. Regime entries and take-profit fills
// carry the P&L the operator watches; fund lifecycle changes are informational.
export const TOAST_TRADE_EVENT_TYPES = new Set([
  'buy_filled',
  'body_tp_filled',
  'tp_filled',
  'fund_closed',
  'fund_draining',
  'fund_reactivated',
  'error',
])

// Map trade event types to toast types
export function tradeEventToToast(event) {
  const typeMap = {
    body_tp_filled: { type: 'success', title: 'Take-Profit Filled' },
    tp_filled: { type: 'success', title: 'Take-Profit Filled' },
    fund_closed: { type: 'info', title: `[${event.exchange}] Fund Closed` },
    fund_draining: { type: 'info', title: `[${event.exchange}] Fund Draining` },
    fund_reactivated: { type: 'info', title: `[${event.exchange}] Fund Reactivated` },
    buy_filled: { type: 'success', title: `[${event.exchange}] Buy Filled` },
    error: { type: 'error', title: `[${event.exchange}] Error` },
  }

  const config = typeMap[event.type] || { type: 'info', title: `[${event.exchange}]` }
  return {
    ...config,
    message: event.message,
  }
}
