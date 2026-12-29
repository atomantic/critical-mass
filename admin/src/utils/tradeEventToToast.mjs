import { formatOperatorErrorText } from './formatOperatorError.mjs'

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

const SCHEDULED_BACKUP_FAILURE_COUNT_RE = /\bfailed\s+(\d+)\s+time\(s\)/i

function getBackupFailureCount(event) {
  const dataFailures = event?.data?.failures
  if (typeof dataFailures === 'number' && Number.isFinite(dataFailures)) {
    return dataFailures
  }
  const message = String(event?.message || '')
  const match = message.match(SCHEDULED_BACKUP_FAILURE_COUNT_RE)
  return match ? Number(match[1]) : null
}

function isBackupRetryAtCap(event) {
  return event?.data?.atCap === true || event?.data?.capReached === true
}

export function isBackgroundSystemWarning(event) {
  if (event?.type !== 'error') return false
  if (String(event?.exchange || '').trim().toLowerCase() !== 'system') return false
  const kind = String(event?.data?.kind || '').trim().toLowerCase()
  const message = String(event?.message || '')
  const failureCount = getBackupFailureCount(event)

  // The backup scheduler emits once on the first failure and once more when retry
  // backoff hits the cap (failures > 1, or failures === 1 when the configured
  // interval is at the 5-minute minimum so the first failure is already at cap).
  // Keep repeated/capped escalations as persistent high-severity error toasts so
  // they cannot auto-dismiss unseen.
  if (isBackupRetryAtCap(event)) return false
  if (failureCount !== null && failureCount > 1) return false

  if (kind) {
    if (kind === 'fundstate') return true
    if (kind === 'archive') return failureCount === 1
    return false
  }

  if (/\bfund[- ]state snapshot\b/i.test(message)) return true
  if (/\bscheduled backup\b/i.test(message)) return failureCount === 1
  return false
}

export const isBackgroundSystemSnapshotError = isBackgroundSystemWarning

// Map trade event types to toast types
export function tradeEventToToast(event) {
  if (isBackgroundSystemWarning(event)) {
    const kind = String(event?.data?.kind || '').trim().toLowerCase()
    const rawMessage = String(event?.message || '')
    const isScheduledArchive = kind === 'archive' || (!kind && /\bscheduled backup\b/i.test(rawMessage))
    return {
      type: 'warning',
      title: isScheduledArchive ? 'Scheduled backup warning' : 'Background snapshot warning',
      message: formatOperatorErrorText(event.message) || event.message,
      sticky: false,
    }
  }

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
  const message = event.type === 'error'
    ? (formatOperatorErrorText(event.message, { exchange: event.exchange }) || event.message)
    : event.message
  return {
    ...config,
    message,
  }
}
