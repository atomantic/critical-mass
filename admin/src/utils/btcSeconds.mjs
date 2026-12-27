// Pure helpers behind the UpDown 1s chart. Times are ms; intervals and ranges are seconds.
import { parseExpiry } from './parseExpiry.mjs'

export const INTERVALS = [1, 5, 15, 30]
export const RANGES = [300, 900, 3600]
const MAX_CANDLES = 300
export const MOVE_SECONDS = [10, 30, 60]

const AMBER_MS = 3_000
const STALE_MS = 10_000

export const isAllowed = (interval, range) => range / interval <= MAX_CANDLES

function mergeByTSlow(existing, incoming, cutoffT) {
  const byT = new Map()
  for (const item of existing) if (item.t >= cutoffT) byT.set(item.t, item)
  for (const item of incoming) if (item.t >= cutoffT) byT.set(item.t, item)
  return [...byT.values()].sort((a, b) => a.t - b.t)
}

function lowerBoundByT(arr, targetT) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid].t < targetT) lo = mid + 1
    else hi = mid
  }
  return lo
}

// Merge by `t`: incoming wins, entries before `cutoffT` are dropped, ascending.
export function mergeByT(existing, incoming, cutoffT) {
  const lo = lowerBoundByT(existing, cutoffT)
  let firstIncoming = 0
  while (firstIncoming < incoming.length && incoming[firstIncoming].t < cutoffT) {
    firstIncoming++
  }
  if (lo === 0 && firstIncoming === incoming.length) {
    return existing
  }
  const result = existing.slice(lo)
  for (let i = firstIncoming; i < incoming.length; i++) {
    const item = incoming[i]
    if (item.t < cutoffT) continue
    const last = result[result.length - 1]
    if (!last || item.t > last.t) {
      result.push(item)
    } else if (item.t === last.t) {
      result[result.length - 1] = item
    } else {
      return mergeByTSlow(existing, incoming, cutoffT)
    }
  }
  return result
}

function emptySlot(chartIndex, t) {
  return {
    chartIndex, t,
    open: null, high: null, low: null, close: null, buyVolume: 0, sellVolume: 0, indexValue: null,
  }
}

function recomputeSlotRange(slots, firstIdx, lastIdx, start, step, bars, index) {
  for (let i = firstIdx; i <= lastIdx; i++) {
    slots[i] = emptySlot(i, start + i * step)
  }
  const rangeStart = start + firstIdx * step
  const rangeEnd = start + (lastIdx + 1) * step
  for (let bi = lowerBoundByT(bars, rangeStart); bi < bars.length; bi++) {
    const bar = bars[bi]
    if (bar.t >= rangeEnd) break
    const slot = slots[Math.floor((bar.t - start) / step)]
    if (!slot) continue
    slot.open ??= bar.open
    slot.high = slot.high === null ? bar.high : Math.max(slot.high, bar.high)
    slot.low = slot.low === null ? bar.low : Math.min(slot.low, bar.low)
    slot.close = bar.close
    slot.buyVolume += bar.buyVolume
    slot.sellVolume += bar.sellVolume
  }
  for (let ii = lowerBoundByT(index, rangeStart); ii < index.length; ii++) {
    const { t, value } = index[ii]
    if (t >= rangeEnd) break
    const slot = slots[Math.floor((t - start) / step)]
    if (slot) slot.indexValue = value
  }
}

// Fixed slots ending at the one containing `nowMs`, or the newest bar if the gateway
// clock is behind the exchange. A slot nothing traded in stays null, so a stalled feed
// shows a growing gap instead of a frozen last candle.
export function buildSlots({ bars, index, interval, range, nowMs }) {
  const step = interval * 1000
  const count = range / interval
  const end = Math.max(nowMs, bars.at(-1)?.t ?? 0)
  const start = Math.floor(end / step) * step - (count - 1) * step
  const slots = Array.from({ length: count }, (_, i) => emptySlot(i, start + i * step))
  const slotFor = (t) => slots[Math.floor((t - start) / step)]
  for (const bar of bars) {
    const slot = slotFor(bar.t)
    if (!slot) continue
    slot.open ??= bar.open
    slot.high = slot.high === null ? bar.high : Math.max(slot.high, bar.high)
    slot.low = slot.low === null ? bar.low : Math.min(slot.low, bar.low)
    slot.close = bar.close
    slot.buyVolume += bar.buyVolume
    slot.sellVolume += bar.sellVolume
  }
  for (const { t, value } of index) {
    const slot = slotFor(t)
    if (slot) slot.indexValue = value
  }
  return slots
}

// Incrementally updates `prevSlots` for sorted `bars`/`index` and optional `dirty` bounds.
// Reuses unchanged slot objects, shifts windows forward without rescanning surviving buckets,
// and falls back to `buildSlots` on snapshots, config switches, or backward clock jumps.
export function updateSlots(prevSlots, { bars, index, interval, range, nowMs, dirty }) {
  const step = interval * 1000
  const count = range / interval
  if (
    !Array.isArray(prevSlots)
    || prevSlots.length !== count
    || !dirty
    || dirty.full
    || (prevSlots.length >= 2 && prevSlots[1].t - prevSlots[0].t !== step)
  ) {
    return buildSlots({ bars, index, interval, range, nowMs })
  }
  const end = Math.max(nowMs, bars.at(-1)?.t ?? 0)
  const nextStart = Math.floor(end / step) * step - (count - 1) * step
  const prevStart = prevSlots[0].t
  if (nextStart < prevStart || (nextStart - prevStart) % step !== 0) {
    return buildSlots({ bars, index, interval, range, nowMs })
  }
  const shift = (nextStart - prevStart) / step
  if (shift >= count) {
    return buildSlots({ bars, index, interval, range, nowMs })
  }

  let dirtyLo = count
  let dirtyHi = -1
  if (dirty.minT != null && dirty.maxT != null) {
    const lo = Math.max(0, Math.floor((dirty.minT - nextStart) / step))
    const hi = Math.min(count - 1, Math.floor((dirty.maxT - nextStart) / step))
    if (lo <= hi) {
      dirtyLo = lo
      dirtyHi = hi
    }
  }
  const hasDirty = dirtyLo <= dirtyHi
  if (shift === 0 && !hasDirty) {
    return prevSlots
  }

  const nextSlots = new Array(count)
  if (shift === 0) {
    for (let i = 0; i < count; i++) nextSlots[i] = prevSlots[i]
  } else {
    const keep = count - shift
    for (let i = 0; i < keep; i++) {
      nextSlots[i] = { ...prevSlots[i + shift], chartIndex: i }
    }
  }

  if (shift > 0 && hasDirty) {
    const tailLo = count - shift
    if (dirtyHi >= tailLo - 1) {
      recomputeSlotRange(nextSlots, Math.min(dirtyLo, tailLo), count - 1, nextStart, step, bars, index)
    } else {
      recomputeSlotRange(nextSlots, dirtyLo, dirtyHi, nextStart, step, bars, index)
      recomputeSlotRange(nextSlots, tailLo, count - 1, nextStart, step, bars, index)
    }
  } else if (shift > 0) {
    recomputeSlotRange(nextSlots, count - shift, count - 1, nextStart, step, bars, index)
  } else {
    recomputeSlotRange(nextSlots, dirtyLo, dirtyHi, nextStart, step, bars, index)
  }
  return nextSlots
}

// Last close minus the close exactly N seconds earlier; null when that second is a gap.
export function priceMoves(bars, { stale }) {
  const moves = { 10: null, 30: null, 60: null }
  if (stale || bars.length === 0) return moves
  const last = bars[bars.length - 1]
  for (let i = bars.length - 2; i >= 0; i--) {
    const bar = bars[i]
    const delta = last.t - bar.t
    if (delta > 60_000) break
    if (delta === 10_000) {
      if (moves[10] === null) moves[10] = last.close - bar.close
    } else if (delta === 30_000) {
      if (moves[30] === null) moves[30] = last.close - bar.close
    } else if (delta === 60_000) {
      if (moves[60] === null) moves[60] = last.close - bar.close
      break
    }
  }
  return moves
}

export function freshness(ageMs) {
  if (ageMs === null || ageMs >= STALE_MS) return 'stale'
  return ageMs >= AMBER_MS ? 'amber' : 'live'
}

// Floor and ceiling to measure from: the operator's held contract, else a configured Up
// contract that has not expired. `held` is undefined until it has been read: show nothing
// rather than distances from the wrong contract.
export function contractBounds(held, contract, nowMs = 0) {
  if (held === undefined) return null
  const action = held?.decision?.action
  if (held?.contract && action !== 'EXPIRED') {
    return { floor: held.contract.floor, ceiling: held.contract.ceiling, label: 'your contract', note: action === 'CHECK_APP' ? 'check the app' : null }
  }
  const expired = parseExpiry(contract?.expiry) <= nowMs
  if (contract?.direction === 'up' && contract.stop && contract.target && !expired) {
    return { floor: contract.stop, ceiling: contract.target, label: 'configured contract', note: null }
  }
  return null
}
