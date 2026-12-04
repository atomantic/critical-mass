// Background band per regime: from its start (clamped to the plotted window) to the next
// regime's start, or the right edge for the latest one; bands entirely off-plot are dropped.
export function regimeZones(sortedRegimes, xScale, windowStart, innerWidth) {
  return sortedRegimes
    .map((regime, i) => ({
      mode: regime.mode,
      startX: xScale(Math.max(regime.timestamp, windowStart)),
      endX: i < sortedRegimes.length - 1 ? xScale(sortedRegimes[i + 1].timestamp) : innerWidth,
    }))
    .filter(({ startX, endX }) => startX < innerWidth && endX > 0)
    .map(({ mode, startX, endX }) => ({ mode, x: Math.max(0, startX), width: Math.min(innerWidth, endX) - Math.max(0, startX) }))
}
