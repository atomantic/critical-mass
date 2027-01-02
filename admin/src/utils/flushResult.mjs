import { formatLogServiceLabel } from './logService.mjs'

// Pure decision logic for a log-flush completion (`logs:flushed`),
// extracted from useLogStream/LogViewer so it can be unit-tested without
// React, a real socket, or a real flush (see #451).

/**
 * Whether a `logs:flushed` payload applies to the currently in-flight flush
 * request. Guards against three ways a stale/duplicate response could
 * otherwise be misapplied:
 *  - no request is pending (already settled — a duplicate error+close, or a
 *    late response after disconnect already resolved it as a failure)
 *  - the payload is for a different process than the one that was flushed
 *  - the selected process has since changed (switched tabs mid-flush)
 */
export const shouldAcceptFlushResult = (pending, data, currentProcessName) => {
  if (!pending || !data) return false
  if (data.processName !== pending.processName) return false
  if (data.processName !== currentProcessName) return false
  if (data.requestId !== undefined && data.requestId !== pending.requestId) return false
  return true
}

/** Builds the one toast a completed flush should produce, success or failure. */
export const flushResultToast = ({ success, reason }, processName, exchange) => {
  const serviceLabel = formatLogServiceLabel(processName, exchange)
  if (success) {
    return {
      type: 'success',
      title: 'Saved Logs Deleted',
      message: `Deleted saved logs for ${serviceLabel}`,
    }
  }
  return {
    type: 'error',
    title: 'Delete Failed',
    message: reason
      ? `Failed to delete saved logs for ${serviceLabel}: ${reason}`
      : `Failed to delete saved logs for ${serviceLabel}`,
  }
}
