import { apiGet } from './apiClient.js'
import { createRequestOwner } from './requestOwner.mjs'
import { shareStructure } from './structuralShare.mjs'

// Regime status snapshot handling shared by the socket hook and the dashboard (#1388).
//
// Status reaches the dashboard from two sources: `regime:status` socket emits
// and HTTP reads of /regime/status (initial load, Retry, post-action refresh).

// The fields a stopped/offline status carries (src/regime-status.js
// buildStoppedRegimeStatus). Everything else (risk, pause, macro, ladder,
// entryMode, autoSwitch, optimizers, fillTimeStats, dryRun, ...) describes a
// running engine only.
export const STOPPED_STATUS_FIELDS = [
  'isRunning', 'isDryRun', 'health', 'position', 'market', 'regime',
  'pendingOrders', 'apy', 'lifecycle', 'celestial', 'placementIntents', 'engineDown',
]

// Generation shared by every snapshot source so the newest one wins regardless
// of whether it arrived over the socket or over HTTP. An HTTP read takes its
// generation when the request starts, so a socket emit that lands while it is
// in flight (e.g. the stopped status right after Stop) beats its response.
let generation = 0
export const nextRegimeStatusSeq = () => ++generation
export const stampRegimeStatus = (status) => ({ status, seq: nextRegimeStatusSeq() })
export const EMPTY_SNAPSHOT = Object.freeze({ status: null, seq: 0 })

// A stopped payload is complete, so it replaces the snapshot, and so does any
// payload that changes the running state. Only running → running emits merge;
// merging a stopped payload would keep the last running snapshot's risk,
// ladder and optimizer fields on screen after Stop.
export function mergeRegimeStatus(prev, next) {
  if (!prev || prev.isRunning !== true || next?.isRunning !== true) return next
  return { ...prev, ...next }
}

// What the dashboard shows when no status has arrived within the freshness window:
// the last snapshot reduced to stopped-status fields, flagged as an unreachable
// engine so running-only panels and actions disappear.
export function toUnreachableStatus(status, { silent = true } = {}) {
  if (!status) return status
  const view = {}
  for (const field of STOPPED_STATUS_FIELDS) {
    if (field in status) view[field] = status[field]
  }
  return {
    ...view,
    isRunning: false,
    engineDown: true,
    statusSilent: silent,
    health: { mode: 'ENGINE_DOWN' },
    market: status.market ? { ...status.market, stale: true } : null,
  }
}

/**
 * Shared per-fund status owner (#1816).
 *
 * Tracks freshness of accepted running snapshots across socket and HTTP sources.
 * Marks silent engines unreachable after the freshness window and triggers a probe.
 * Maintains explicit states for offline success and retryable probe failure,
 * while retaining the last financial snapshot with a stale marker.
 */
export function createFundStatusOwner({
  exchange,
  pair,
  pairQuery = pair ? `?pair=${encodeURIComponent(pair)}` : '',
  initialStatus = null,
  initialSeq = 0,
  staleMs,
  fetchImpl,
  fetchStatus,
  requestOwner = createRequestOwner(fetchImpl ? { fetchImpl } : { readImpl: apiGet }),
  onUpdate,
} = {}) {
  let latestSnapshot = initialStatus
    ? { status: initialStatus, seq: initialSeq || nextRegimeStatusSeq() }
    : EMPTY_SNAPSHOT
  let silentSeq = null
  let timer = null
  let pendingProbe = null
  let probeFailed = false
  let probeError = null
  let disposed = false

  const getSnapshot = () => {
    const raw = latestSnapshot.status
    const isSilent = Boolean(raw) && silentSeq === latestSnapshot.seq
    const isStale = isSilent || probeFailed || Boolean(raw?.engineDown || raw?.market?.stale)

    const effectiveStatus = isSilent || probeFailed ? toUnreachableStatus(raw, { silent: isSilent }) : raw

    return {
      status: effectiveStatus,
      seq: latestSnapshot.seq,
      isRunning: effectiveStatus?.isRunning === true,
      isSilent,
      isStale,
      probeFailed,
      probeError,
    }
  }

  const notify = () => {
    if (!disposed) onUpdate?.(getSnapshot())
  }

  const clearWatchdog = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  const armWatchdog = (seq) => {
    clearWatchdog()
    if (disposed || staleMs == null) return
    timer = setTimeout(() => {
      handleSilence(seq)
    }, staleMs)
  }

  const handleSilence = (expectedSeq) => {
    if (disposed) return
    if (latestSnapshot.seq !== expectedSeq) return
    if (latestSnapshot.status?.isRunning !== true) return

    silentSeq = expectedSeq
    notify()

    probe()
  }

  const readStatus = async (seq) => {
    let status
    let error
    if (fetchStatus) {
      const token = requestOwner.claim()
      try {
        const result = await fetchStatus({ signal: requestOwner.getSignal(), exchange, pair, pairQuery })
        status = result?.status ?? result
      } catch (err) {
        error = err.message
      }
      if (disposed || !requestOwner.owns(token)) return false
    }

    if (!fetchStatus || (status === undefined && !error)) {
      const res = await requestOwner.read(`/api/${exchange}/regime/status${pairQuery}`)
      if (disposed || !res.owned) return false
      if (res.ok) {
        status = res.data?.engineDown === true
          ? { ...res.data.status, isRunning: false, engineDown: true }
          : res.data?.status
      } else {
        error = res.status ? `Status fetch failed: HTTP ${res.status}` : 'Status request failed'
      }
    }

    if (status && typeof status === 'object' && !Array.isArray(status)) {
      acceptSnapshot(status, seq)
      return true
    }

    pendingProbe = null
    probeFailed = true
    probeError = error || 'Invalid status response'
    notify()
    return false
  }

  const probe = ({ replace = false } = {}) => {
    if (disposed || !exchange) return
    if (pendingProbe && !replace) return pendingProbe.promise
    const pending = { seq: nextRegimeStatusSeq() }
    pendingProbe = pending
    pending.promise = readStatus(pending.seq)
    return pending.promise
  }

  const acceptSnapshot = (newStatus, seq, { isSocket = false } = {}) => {
    if (disposed || !newStatus) return
    const incomingSeq = seq ?? nextRegimeStatusSeq()

    // A cached copy of an already-accepted event is not fresh evidence.
    if (latestSnapshot.status && incomingSeq <= latestSnapshot.seq) return

    const merged = isSocket
      ? mergeRegimeStatus(latestSnapshot.status, newStatus)
      : newStatus

    latestSnapshot = { status: shareStructure(latestSnapshot.status, merged), seq: incomingSeq }
    silentSeq = null
    probeFailed = false
    probeError = null
    // A socket event queued before a read can render while it is pending,
    // while one received afterward supersedes and aborts the older read.
    if (pendingProbe && incomingSeq >= pendingProbe.seq) {
      if (incomingSeq > pendingProbe.seq) requestOwner.invalidate()
      pendingProbe = null
    }

    if (merged?.isRunning === true) {
      armWatchdog(incomingSeq)
    } else {
      clearWatchdog()
    }

    notify()
    return latestSnapshot
  }

  const retry = (options) => probe(options)

  const updateStatus = (update, seq) => {
    acceptSnapshot(update(latestSnapshot.status), seq)
  }

  const dispose = () => {
    disposed = true
    clearWatchdog()
    requestOwner.invalidate()
  }

  if (latestSnapshot.status?.isRunning === true) {
    armWatchdog(latestSnapshot.seq)
  }

  return {
    acceptSnapshot,
    updateStatus,
    probe,
    retry,
    getSnapshot,
    dispose,
    get isDisposed() { return disposed },
  }
}
