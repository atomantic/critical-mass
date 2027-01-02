// Pure event-scoping helpers for useLogStream, extracted so subscription and
// error correlation can be unit-tested without React or a live socket.

/**
 * Whether an incoming stream event (`logs:batch`, `logs:line`, `logs:subscribed`,
 * `logs:unsubscribed`, `logs:terminal`) belongs to the currently active
 * subscription. Rejects events for other processes or older subscription
 * generations, while accepting legacy gateway payloads that omit `subscriptionId`
 * when `processName` matches.
 */
export const matchesActiveSubscription = (activeSubscription, data) => {
  if (!activeSubscription || !activeSubscription.processName || activeSubscription.subscriptionId == null) {
    return false
  }
  if (!data || typeof data !== 'object') return false
  if (data.processName !== activeSubscription.processName) return false
  if (data.subscriptionId !== undefined && data.subscriptionId !== activeSubscription.subscriptionId) {
    return false
  }
  return true
}

const matchesPendingFlushError = (pendingFlush, data, currentProcessName) => {
  if (!pendingFlush || !pendingFlush.processName) return false
  if (pendingFlush.processName !== currentProcessName) return false
  if (data.processName !== undefined && data.processName !== pendingFlush.processName) return false
  if (data.requestId !== undefined && data.requestId !== pendingFlush.requestId) return false
  return true
}

const matchesActiveSubscribeError = (activeSubscription, data) => {
  if (!activeSubscription || !activeSubscription.processName || activeSubscription.subscriptionId == null) {
    return false
  }
  if (data.processName !== undefined && data.processName !== activeSubscription.processName) return false
  if (data.subscriptionId !== undefined && data.subscriptionId !== activeSubscription.subscriptionId) return false
  return true
}

/**
 * Classifies an incoming `logs:error` payload as belonging to the active flush
 * (`'flush'`), the active stream subscription (`'subscribe'`), or neither
 * (`'ignore'`).
 *
 * Scoped gateway errors always carry `operation: 'subscribe' | 'flush'`, keeping
 * flush failures isolated from live stream status and stale subscribe errors
 * isolated from in-flight flushes. Legacy unscoped `{ error }` payloads without
 * `operation` fall back to settling an in-flight flush for `currentProcessName`
 * if one exists, or the active subscription otherwise.
 */
export const classifyLogError = (activeSubscription, pendingFlush, data, currentProcessName) => {
  if (!data || typeof data !== 'object') return 'ignore'

  if (data.operation === 'flush') {
    return matchesPendingFlushError(pendingFlush, data, currentProcessName) ? 'flush' : 'ignore'
  }
  if (data.operation === 'subscribe') {
    return matchesActiveSubscribeError(activeSubscription, data) ? 'subscribe' : 'ignore'
  }
  if (data.operation !== undefined) {
    return 'ignore'
  }

  // Legacy payloads without `operation`: honor explicit token if present.
  if (data.requestId !== undefined) {
    return matchesPendingFlushError(pendingFlush, data, currentProcessName) ? 'flush' : 'ignore'
  }
  if (data.subscriptionId !== undefined) {
    return matchesActiveSubscribeError(activeSubscription, data) ? 'subscribe' : 'ignore'
  }

  if (data.processName !== undefined && data.processName !== currentProcessName) {
    return 'ignore'
  }
  if (matchesPendingFlushError(pendingFlush, data, currentProcessName)) {
    return 'flush'
  }
  if (matchesActiveSubscribeError(activeSubscription, data)) {
    return 'subscribe'
  }
  return 'ignore'
}
