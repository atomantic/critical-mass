import { apiGet } from './apiClient.js'
import { createRequestOwner } from './requestOwner.mjs'
import { pendingStart } from './startState.mjs'
import { shareStructure } from './structuralShare.mjs'

// Regime status snapshot handling shared by the socket hook and the dashboard (#1388).
//
// Status reaches the dashboard from two sources: `regime:status` socket emits
// and HTTP reads of /regime/status (initial load, Retry, post-action refresh).

// The fields a stopped/offline status carries (src/regime/regime-status.js
// buildStoppedRegimeStatus). Everything else (risk, pause, macro, ladder,
// entryMode, autoSwitch, optimizers, fillTimeStats, dryRun, ...) describes a
// running engine only.
export const STOPPED_STATUS_FIELDS = [
  'isRunning', 'isDryRun', 'health', 'position', 'market', 'regime',
  'pendingOrders', 'apy', 'lifecycle', 'celestial', 'placementIntents', 'engineDown',
  'config', 'startup',
]

// Generation shared by every snapshot source so the newest one wins regardless
// of whether it arrived over the socket or over HTTP. An HTTP read takes its
// generation when the request starts, so a socket emit that lands while it is
// in flight (e.g. the stopped status right after Stop) beats its response.
let generation = 0
const nextRegimeStatusSeq = () => ++generation
const EMPTY_SNAPSHOT = Object.freeze({ status: null, seq: 0 })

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
  staleMs,
  watch = true,
  onUpdate,
} = {}) {
  const pairQuery = pair ? `?pair=${encodeURIComponent(pair)}` : ''
  // readImpl keeps a failed reply's body, which can say why the fund is down.
  const requestOwner = createRequestOwner({ readImpl: apiGet })
  let latestSnapshot = EMPTY_SNAPSHOT
  let hasFullStatus = false
  let silentSeq = null
  let timer = null
  let pendingProbe = null
  let probeFailed = false
  let probeError = null
  let failedStartup = null
  let disposed = false
  let watchdogEnabled = watch

  const getSnapshot = () => {
    const raw = latestSnapshot.status
    const isSilent = Boolean(raw) && silentSeq === latestSnapshot.seq
    // A price taken from the last fill (market.stale on a stopped or closed
    // fund) is a priced status, not an unreachable engine.
    const isStale = isSilent || probeFailed || Boolean(raw?.engineDown)
    const priceStale = Boolean(raw?.market?.stale)

    // A failed read cannot establish that the engine stopped. Keep every field
    // needed to operate on the last accepted position, with stale pricing.
    const effectiveStatus = probeFailed && raw
      ? { ...raw, statusSilent: isSilent, market: raw.market ? { ...raw.market, stale: true } : null }
      : isSilent ? toUnreachableStatus(raw) : raw

    return {
      status: effectiveStatus,
      seq: latestSnapshot.seq,
      isRunning: effectiveStatus?.isRunning === true,
      isSilent,
      isStale,
      priceStale,
      probeFailed,
      probeError,
      startup: pendingStart(failedStartup ?? effectiveStatus?.startup),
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
    if (disposed || !watchdogEnabled || staleMs == null) return
    timer = setTimeout(() => {
      handleSilence(seq)
    }, staleMs)
  }

  const setWatchdogEnabled = (enabled) => {
    watchdogEnabled = enabled
    if (enabled) {
      if (latestSnapshot.status?.isRunning === true) armWatchdog(latestSnapshot.seq)
    } else {
      clearWatchdog()
      if (silentSeq !== null) {
        silentSeq = null
        notify()
      }
    }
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
    const res = await requestOwner.read(`/api/${exchange}/regime/status${pairQuery}`)
    if (disposed || !res.owned) return false

    const status = res.ok && (res.data?.engineDown === true
      ? { ...res.data.status, isRunning: false, engineDown: true }
      : res.data?.status)

    if (status && typeof status === 'object' && !Array.isArray(status)) {
      acceptSnapshot(status, seq)
      return true
    }

    pendingProbe = null
    probeFailed = true
    failedStartup = pendingStart(res.data?.startup)
    probeError = res.ok ? 'Invalid status response' : res.error || 'Status request failed'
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

  const acceptSnapshot = (newStatus, seq, { isSocket = false, isPatch = false } = {}) => {
    if (disposed || !newStatus) return
    const incomingSeq = seq ?? nextRegimeStatusSeq()

    // A cached copy of an already-accepted event is not fresh evidence.
    if (latestSnapshot.status && incomingSeq <= latestSnapshot.seq) return

    const merged = isSocket
      ? mergeRegimeStatus(latestSnapshot.status, newStatus)
      : newStatus

    latestSnapshot = { status: shareStructure(latestSnapshot.status, merged), seq: incomingSeq }
    if (!isPatch) hasFullStatus = true
    silentSeq = null
    probeFailed = false
    probeError = null
    failedStartup = null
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
    acceptSnapshot(update(latestSnapshot.status), seq, { isPatch: true })
    // A patch that superseded the first read leaves no position or market data,
    // so read again. Each patch starts at most one read, and a failed read waits
    // for Retry. An unreachable engine is read when a later event reports it back.
    if (!hasFullStatus && !latestSnapshot.status?.engineDown) probe()
  }

  const dispose = () => {
    disposed = true
    clearWatchdog()
    requestOwner.invalidate()
  }

  return {
    acceptSnapshot,
    updateStatus,
    probe,
    retry,
    getSnapshot,
    setWatchdogEnabled,
    dispose,
    get isDisposed() { return disposed },
  }
}
